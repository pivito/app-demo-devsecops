#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$ROOT"

CONTEXT="kind-devsecops"
NAMESPACE="sre-lab"
LEASE="sre-experiment-lock"

OWNER="${1:?Indica el propietario caducado}"
CONFIRMATION="${2:-}"

BASE_URL="${BASE_URL:-http://127.0.0.1:18083}"

[[ "$OWNER" =~ ^crash-test-[0-9]+-[0-9]+$ ]]

if [[ "$CONFIRMATION" != "--confirm-owner-stopped" ]]; then
  echo "ERROR: Debes confirmar que el propietario esta detenido"
  exit 1
fi

DEST="$ROOT/sre-artifacts/lock-recovery/$OWNER"

test -f "$DEST/acquired.json"
test -f "$DEST/expired.json"
test -f "$ROOT/sre-artifacts/reference-item.json"

TMP_DIR=$(mktemp -d)

trap 'rm -rf "$TMP_DIR"' EXIT

k() {
  kubectl \
    --context "$CONTEXT" \
    --namespace "$NAMESPACE" \
    --request-timeout=15s \
    "$@"
}


echo "========== VALIDAR RECOVERY JOURNAL =========="

env -u SRE_OPERATOR_KUBECONFIG \
  ./sre/recovery/assert-journal-idle.sh \
  > "$TMP_DIR/journal-before.json"

echo "========== VALIDAR LEASE CADUCADO =========="

env -u SRE_OPERATOR_KUBECONFIG \
  node sre/lock/lease.js status \
  > "$TMP_DIR/status.json"

jq -e --arg owner "$OWNER" '
  .state == "RECOVERY_REQUIRED"
  and .holder == $owner
' "$TMP_DIR/status.json"

k get lease "$LEASE" -o json \
  > "$TMP_DIR/lease-before.json"

RV=$(jq -er '.metadata.resourceVersion' \
  "$TMP_DIR/lease-before.json")

jq -e \
  --arg owner "$OWNER" \
  --arg rv "$RV" '
    .spec.holderIdentity == $owner
    and .metadata.resourceVersion == $rv
  ' "$TMP_DIR/lease-before.json"

jq -e --arg rv "$RV" '
  .resource_version == $rv
' "$TMP_DIR/status.json"

jq -e --arg owner "$OWNER" --arg rv "$RV" '
  .holder == $owner
  and .resource_version == $rv
  and .state == "RECOVERY_REQUIRED"
' "$DEST/expired.json"

echo "========== VALIDAR DEPLOYMENT =========="

k get deployment app-sre -o json |
  jq -e '
    .spec.replicas == 1
    and .status.readyReplicas == 1
    and .status.availableReplicas == 1
    and .status.observedGeneration == .metadata.generation
    and (
      [
        .spec.template.spec.containers[]
        | select(.name == "app")
        | .env[]
        | select(.name == "PGHOST")
        | .value
      ] == ["postgres.sre-lab.svc.cluster.local"]
    )
  '

echo "========== VALIDAR POSTGRESQL =========="

k get statefulset postgres -o json |
  jq -e '
    .spec.replicas == 1
    and .status.readyReplicas == 1
    and .status.observedGeneration == .metadata.generation
  '

echo "========== VALIDAR ALMACENAMIENTO =========="

k get pvc data-postgres-0 -o json |
  jq -e '.status.phase == "Bound"'

echo "========== VALIDAR HEALTH =========="

curl -fsS --max-time 10 "$BASE_URL/health" |
  jq -e '.status == "UP"'

curl -fsS --max-time 10 "$BASE_URL/health/db" |
  jq -e '
    .status == "UP"
    and .dependency == "postgresql"
  '

echo "========== VALIDAR REGISTRO ORIGINAL =========="

REFERENCE="$ROOT/sre-artifacts/reference-item.json"

ITEM_ID=$(jq -er '
  .id | select(
    type == "number"
    and . > 0
    and . == floor
  )
' "$REFERENCE")

HTTP_CODE=$(curl \
  --silent \
  --show-error \
  --max-time 15 \
  --output "$TMP_DIR/functional-response.json" \
  --write-out '%{http_code}' \
  "$BASE_URL/api/items/$ITEM_ID")

[[ "$HTTP_CODE" == "200" ]]

jq -e \
  --slurpfile actual "$TMP_DIR/functional-response.json" '
    . == $actual[0]
  ' "$REFERENCE"

echo "========== REVALIDAR PROPIETARIO =========="

env -u SRE_OPERATOR_KUBECONFIG \
  node sre/lock/lease.js status |
  jq -e --arg owner "$OWNER" --arg rv "$RV" '
    .state == "RECOVERY_REQUIRED"
    and .holder == $owner
    and .resource_version == $rv
  '

echo "========== PREPARAR LIBERACION SUPERVISADA =========="

jq '
  .spec = {
    leaseTransitions: (.spec.leaseTransitions // 0)
  }
  | del(.metadata.managedFields)
' "$TMP_DIR/lease-before.json" \
  > "$TMP_DIR/lease-replacement.json"

cp "$TMP_DIR/lease-before.json" \
  "$DEST/lease-before-recovery.json"

cp "$TMP_DIR/functional-response.json" \
  "$DEST/functional-response.json"

jq -n \
  --arg owner "$OWNER" \
  --arg rv "$RV" \
  --arg timestamp "$(date -u +%FT%TZ)" \
  '{
    schema_version: "1.0",
    owner: $owner,
    resource_version: $rv,
    timestamp: $timestamp,
    recovery_type: "supervised_crash_test",
    owner_stopped_confirmed: true,
    infrastructure_verified: true,
    functional_test_passed: true,
    release_pending: true
  }' > "$DEST/recovery-intent.json"


echo "========== REVALIDAR RECOVERY JOURNAL =========="

env -u SRE_OPERATOR_KUBECONFIG \
  ./sre/recovery/assert-journal-idle.sh \
  > "$TMP_DIR/journal-final.json"

if ! cmp -s \
  "$TMP_DIR/journal-before.json" \
  "$TMP_DIR/journal-final.json"; then

  echo "ERROR: RECOVERY_JOURNAL_CHANGED" >&2
  exit 1

fi

cp "$TMP_DIR/journal-before.json" \
  "$DEST/journal-before-recovery.json"

cp "$TMP_DIR/journal-final.json" \
  "$DEST/journal-final-recovery.json"

echo "========== LIBERAR LEASE MEDIANTE CAS =========="

k replace -f "$TMP_DIR/lease-replacement.json" \
  -o json > "$DEST/lease-after-recovery.json"

jq -e '
  (.spec.holderIdentity // "") == ""
' "$DEST/lease-after-recovery.json"

env -u SRE_OPERATOR_KUBECONFIG \
  node sre/lock/lease.js status |
  tee "$DEST/final-status.json" |
  jq -e '.state == "FREE"'

jq -n \
  --arg owner "$OWNER" \
  --arg timestamp "$(date -u +%FT%TZ)" \
  '{
    schema_version: "1.0",
    owner: $owner,
    timestamp: $timestamp,
    recovery_type: "supervised_crash_test",
    infrastructure_verified: true,
    functional_test_passed: true,
    lease_released: true,
    execution_authorized_by_ai: false,
    passed: true
  }' > "$DEST/recovery-result.json"

echo "PASS: Recuperacion supervisada completada"
echo "Artefactos: $DEST"
