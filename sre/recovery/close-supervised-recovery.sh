#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

unset KUBECONFIG
unset SRE_OPERATOR_KUBECONFIG
unset SRE_KUBECONFIG

NAMESPACE="sre-lab"
CONTEXT="kind-devsecops"
LEASE="sre-experiment-lock"

RUN_ID="${1:?Indica RUN_ID}"
MODE="${2:---check}"

[[ "$RUN_ID" =~ ^[a-zA-Z0-9._-]{1,100}$ ]]
[[ "$MODE" == "--check" || "$MODE" == "--apply" ]]

OWNER="sre-$RUN_ID"

SOURCE="$ROOT/sre-artifacts/supervised-recovery/$RUN_ID"

test -d "$SOURCE"

export ARTIFACT_DIR

ARTIFACT_DIR=$(mktemp -d "$SOURCE/closure.XXXXXX")

PORT="${SRE_RECOVERY_PORT:-18087}"
SERVICE_PORT=3000

[[ "$PORT" =~ ^[0-9]{4,5}$ ]]
(( 10#$PORT >= 1024 && 10#$PORT <= 65535 ))

export BASE_URL="http://127.0.0.1:$PORT"

KUBE_ARGS=(--context "$CONTEXT")
PF_PID=""

source "$ROOT/sre/lib/port-forward.sh"

trap 'stop_forward || true' EXIT

k() {
  kubectl "${KUBE_ARGS[@]}" \
    --namespace "$NAMESPACE" \
    --request-timeout=15s "$@"
}

echo "========== PREFLIGHT =========="

[[ "$(kubectl config current-context)" == "$CONTEXT" ]]

(
  cd "$SOURCE"
  sha256sum -c SHA256SUMS
)

echo "========== LEASE =========="

k get lease "$LEASE" -o json \
  > "$ARTIFACT_DIR/lease-original.json"

node sre/lock/lease.js status \
  > "$ARTIFACT_DIR/lease-status.json"

jq -e --arg owner "$OWNER" '
  .state == "RECOVERY_REQUIRED"
  and .holder == $owner
' "$ARTIFACT_DIR/lease-status.json"

LEASE_UID=$(jq -er '.metadata.uid' \
  "$ARTIFACT_DIR/lease-original.json")

LEASE_RV=$(jq -er '.metadata.resourceVersion' \
  "$ARTIFACT_DIR/lease-original.json")

TRANSITION=$(jq -er '.spec.leaseTransitions' \
  "$ARTIFACT_DIR/lease-original.json")

jq -e \
  --arg rv "$LEASE_RV" \
  --argjson transition "$TRANSITION" '
    .resource_version == $rv
    and .transitions == $transition
  ' "$ARTIFACT_DIR/lease-status.json"

echo "========== JOURNAL =========="

node sre/recovery/journal.js status \
  > "$ARTIFACT_DIR/journal-status.json"

jq -e \
  --arg run "$RUN_ID" \
  --arg owner "$OWNER" \
  --arg uid "$LEASE_UID" \
  --argjson transition "$TRANSITION" '
    .journal.phase == "RESTORING"
    and .journal.run_id == $run
    and .journal.owner == $owner
    and .journal.lease_uid == $uid
    and .journal.lease_transition == $transition
    and .journal.original_state.postgres_hostname ==
      "postgres.sre-lab.svc.cluster.local"
    and .journal.original_state.postgres_replicas == 1
  ' "$ARTIFACT_DIR/journal-status.json"

JOURNAL_UID=$(jq -er '.uid' \
  "$ARTIFACT_DIR/journal-status.json")

JOURNAL_RV=$(jq -er '.resource_version' \
  "$ARTIFACT_DIR/journal-status.json")

JOURNAL_NAME=$(
  k get configmaps -o json |
    jq -er --arg uid "$JOURNAL_UID" '
      .items[]
      | select(.metadata.uid == $uid)
      | .metadata.name
    '
)

k get configmap "$JOURNAL_NAME" -o json \
  > "$ARTIFACT_DIR/journal-original.json"

jq -e \
  --arg uid "$JOURNAL_UID" \
  --arg rv "$JOURNAL_RV" '
    .metadata.uid == $uid
    and .metadata.resourceVersion == $rv
  ' "$ARTIFACT_DIR/journal-original.json"

jq -e \
  --slurpfile status "$ARTIFACT_DIR/journal-status.json" '
    (.data["journal.json"] | fromjson)
      == $status[0].journal
  ' "$ARTIFACT_DIR/journal-original.json"

echo "========== PROCESOS LOCALES =========="

if pgrep -af \
  '[r]un-experiment-v2.sh|[h]eartbeat.sh|[p]ort-forward.*18084'
then
  echo "ERROR: Procesos potencialmente activos"
  exit 1
fi

echo "========== INFRAESTRUCTURA =========="

k get deployment app-sre -o json |
  jq '{
    desired: .spec.replicas,
    ready: .status.readyReplicas,
    available: .status.availableReplicas,
    generation: .metadata.generation,
    observed: .status.observedGeneration,
    postgres_hostname: (
      .spec.template.spec.containers[]
      | select(.name == "app")
      | .env[]
      | select(.name == "PGHOST")
      | .value
    )
  }' > "$ARTIFACT_DIR/deployment-check.json"

jq -e '
  .desired == 1
  and .ready == 1
  and .available == 1
  and .generation == .observed
  and .postgres_hostname ==
    "postgres.sre-lab.svc.cluster.local"
' "$ARTIFACT_DIR/deployment-check.json"

k get statefulset postgres -o json |
  jq '{
    desired: .spec.replicas,
    ready: .status.readyReplicas,
    generation: .metadata.generation,
    observed: .status.observedGeneration
  }' > "$ARTIFACT_DIR/postgres-check.json"

jq -e '
  .desired == 1
  and .ready == 1
  and .generation == .observed
' "$ARTIFACT_DIR/postgres-check.json"

k get pvc data-postgres-0 -o json |
  jq '{
    uid: .metadata.uid,
    volume: .spec.volumeName,
    phase: .status.phase
  }' > "$ARTIFACT_DIR/storage-check.json"

jq -e \
  --slurpfile original "$SOURCE/storage-state.json" '
    .phase == "Bound"
    and .uid == $original[0].uid
    and .volume == $original[0].volume
  ' "$ARTIFACT_DIR/storage-check.json"

echo "========== REFERENCIA ORIGINAL =========="

jq '.journal.reference_item' \
  "$ARTIFACT_DIR/journal-status.json" \
  > "$ARTIFACT_DIR/reference-item.json"

jq -e \
  --slurpfile ref "$SOURCE/reference-item.json" '
    . == $ref[0]
  ' "$ARTIFACT_DIR/reference-item.json"

echo "========== VERIFICACION FUNCIONAL =========="

start_forward

curl -fsS --max-time 10 \
  "$BASE_URL/health/db" |
  jq -e '.status == "UP"'

./sre/tests/functional-test.sh recovery

stop_forward

jq -e \
  --slurpfile ref "$ARTIFACT_DIR/reference-item.json" '
    .phase == "recovery"
    and .method == "GET"
    and .path == ("/api/items/" + ($ref[0].id | tostring))
    and .http_status == 200
    and .matches_baseline == true
    and .response == $ref[0]
  ' "$ARTIFACT_DIR/recovery.json"

assert_lease_unchanged() {

  k get lease "$LEASE" -o json |
    jq -e \
      --arg uid "$LEASE_UID" \
      --arg rv "$LEASE_RV" \
      --arg owner "$OWNER" '
        .metadata.uid == $uid
        and .metadata.resourceVersion == $rv
        and .spec.holderIdentity == $owner
      ' >/dev/null

}

assert_lease_unchanged

echo "========== PREPARAR TRANSICION =========="

NOW=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)

jq --arg now "$NOW" '
  del(.metadata.managedFields)
  | .data["journal.json"] |= (
      fromjson
      | .phase = "RECOVERY_VERIFIED"
      | .recovery_verified = true
      | .updated_at = $now
      | tojson
    )
' "$ARTIFACT_DIR/journal-original.json" \
  > "$ARTIFACT_DIR/journal-verified-request.json"

if [[ "$MODE" == "--check" ]]; then

  echo "========== SERVER DRY RUN =========="

  k replace --dry-run=server -f \
    "$ARTIFACT_DIR/journal-verified-request.json" \
    -o json > "$ARTIFACT_DIR/dry-run.json"

  echo "PASS: Validacion administrativa completada"
  echo "NO SE HAN MODIFICADO LEASE NI JOURNAL"
  echo "Artefactos: $ARTIFACT_DIR"

  exit 0

fi

[[ "${SRE_CONFIRM_OWNER_STOPPED:-}" == "$OWNER" ]] || {
  echo "ERROR: Falta confirmacion administrativa"
  exit 1
}

echo "========== RECOVERY VERIFIED =========="

assert_lease_unchanged

k replace \
  -f "$ARTIFACT_DIR/journal-verified-request.json" \
  -o json > "$ARTIFACT_DIR/journal-verified.json"

jq -e --arg uid "$JOURNAL_UID" '
  .metadata.uid == $uid
  and (
    .data["journal.json"] | fromjson |
    .phase == "RECOVERY_VERIFIED"
    and .recovery_verified == true
  )
' "$ARTIFACT_DIR/journal-verified.json"

echo "========== JOURNAL IDLE =========="

assert_lease_unchanged

jq '
  del(.metadata.managedFields)
  | .data["journal.json"] = ({
      schema_version: "1.0",
      phase: "IDLE",
      run_id: null,
      owner: null,
      lease_uid: null,
      lease_transition: null,
      scenario: null,
      original_state: null,
      reference_item: null,
      updated_at: null,
      recovery_verified: false
    } | tojson)
' "$ARTIFACT_DIR/journal-verified.json" \
  > "$ARTIFACT_DIR/journal-idle-request.json"

k replace \
  -f "$ARTIFACT_DIR/journal-idle-request.json" \
  -o json > "$ARTIFACT_DIR/journal-idle.json"

./sre/recovery/assert-journal-idle.sh

echo "========== RELEASE EXPIRED LEASE =========="

assert_lease_unchanged

jq '
  del(.metadata.managedFields)
  | .spec = {
      leaseTransitions: .spec.leaseTransitions
    }
' "$ARTIFACT_DIR/lease-original.json" \
  > "$ARTIFACT_DIR/lease-release-request.json"

k replace \
  -f "$ARTIFACT_DIR/lease-release-request.json" \
  -o json > "$ARTIFACT_DIR/lease-released.json"

node sre/lock/lease.js status |
  tee "$ARTIFACT_DIR/lease-final.json" |
  jq -e '.state == "FREE"'

./sre/recovery/assert-journal-idle.sh |
  tee "$ARTIFACT_DIR/journal-final.json"

(
  cd "$ARTIFACT_DIR"
  sha256sum ./*.json > SHA256SUMS
  sha256sum -c SHA256SUMS
)

echo "PASS: Recuperacion administrativa completada"
echo "Artefactos: $ARTIFACT_DIR"
