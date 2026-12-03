#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

unset KUBECONFIG
unset SRE_OPERATOR_KUBECONFIG
unset SRE_KUBECONFIG

CONTEXT="kind-devsecops"
NAMESPACE="sre-lab"

RUN_ID="${1:?Falta RUN_ID}"
MODE="${2:---check}"
OWNER="sre-$RUN_ID"

[[ "$RUN_ID" =~ ^[a-zA-Z0-9._-]{1,100}$ ]]

case "$MODE" in
  --check|--apply) ;;
  *) echo "ERROR: Modo no soportado"; exit 2 ;;
esac

[[ "$(kubectl config current-context)" == "$CONTEXT" ]]

k() {
  kubectl --context "$CONTEXT" \
    --namespace "$NAMESPACE" "$@"
}

exec 9>/tmp/devsecops-sre-admin-recovery.lock
flock -n 9 || {
  echo "ERROR: Otra recuperacion administrativa activa"
  exit 1
}

DEST="$ROOT/sre-artifacts/supervised-recovery/$RUN_ID"

mkdir -p "$DEST"

AUDIT=$(mktemp -d "$DEST/restore.XXXXXX")

echo "========== LEASE =========="

k get lease sre-experiment-lock -o json \
  > "$AUDIT/lease-original.json"

node sre/lock/lease.js status \
  > "$AUDIT/lease-status.json"

jq -e --arg owner "$OWNER" '
  .state == "RECOVERY_REQUIRED"
  and .holder == $owner
' "$AUDIT/lease-status.json"

LEASE_UID=$(jq -er '.metadata.uid' \
  "$AUDIT/lease-original.json")

LEASE_RV=$(jq -er '.metadata.resourceVersion' \
  "$AUDIT/lease-original.json")

TRANSITION=$(jq -er '.spec.leaseTransitions' \
  "$AUDIT/lease-original.json")

jq -e --arg rv "$LEASE_RV" '
  .resource_version == $rv
' "$AUDIT/lease-status.json"

echo "========== RECOVERY JOURNAL =========="

k get configmap sre-recovery-journal -o json \
  > "$AUDIT/journal-original.json"

jq -e '.data["journal.json"] | fromjson' \
  "$AUDIT/journal-original.json" \
  > "$AUDIT/journal.json"

node - "$AUDIT/journal.json" <<'JS'
const fs = require('node:fs');
const { validateJournal } = require('./sre/recovery/journal.js');

validateJournal(
  JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
);

console.log('PASS: Journal schema');
JS

jq -e \
  --arg run "$RUN_ID" \
  --arg owner "$OWNER" \
  --arg uid "$LEASE_UID" \
  --argjson transition "$TRANSITION" '
    .run_id == $run
    and .owner == $owner
    and .lease_uid == $uid
    and .lease_transition == $transition
    and (
      .phase == "MUTATION_PENDING"
      or .phase == "INCIDENT_ACTIVE"
      or .phase == "RESTORING"
    )
  ' "$AUDIT/journal.json"

SCENARIO=$(jq -er '.scenario' "$AUDIT/journal.json")
PHASE=$(jq -er '.phase' "$AUDIT/journal.json")

ORIGINAL_HOST=$(jq -er \
  '.original_state.postgres_hostname' \
  "$AUDIT/journal.json")

ORIGINAL_REPLICAS=$(jq -er \
  '.original_state.postgres_replicas' \
  "$AUDIT/journal.json")

[[ "$ORIGINAL_HOST" == "postgres.sre-lab.svc.cluster.local" ]]
[[ "$ORIGINAL_REPLICAS" == "1" ]]

case "$SCENARIO" in
  configuration-error|insufficient-evidence|postgres-unavailable) ;;
  *) echo "ERROR: Escenario desconocido"; exit 1 ;;
esac

jq -e '.reference_item' "$AUDIT/journal.json" \
  > "$AUDIT/reference-item.json"

assert_expired_lease() {

  node sre/lock/lease.js status |
    jq -e \
      --arg owner "$OWNER" \
      --arg rv "$LEASE_RV" \
      --argjson transition "$TRANSITION" '
        .state == "RECOVERY_REQUIRED"
        and .holder == $owner
        and .resource_version == $rv
        and .transitions == $transition
      ' >/dev/null || return 1

  k get lease sre-experiment-lock -o json |
    jq -e --arg uid "$LEASE_UID" \
      --arg rv "$LEASE_RV" '
        .metadata.uid == $uid
        and .metadata.resourceVersion == $rv
      ' >/dev/null || return 1

}

echo "========== RECOVERY PLAN =========="

jq '{
  run_id,
  owner,
  phase,
  scenario,
  original_state,
  reference_item
}' "$AUDIT/journal.json"

if [[ "$MODE" == "--check" ]]; then

  echo "PASS: Plan validado sin mutaciones"
  echo "Artefactos: $AUDIT"
  exit 0

fi

[[ "${SRE_CONFIRM_OWNER_STOPPED:-}" == "$OWNER" ]] || {
  echo "ERROR: Falta confirmacion del ejecutor detenido"
  exit 1
}

assert_expired_lease

echo "========== JOURNAL RESTORING =========="

if [[ "$PHASE" != "RESTORING" ]]; then

  node - \
    "$AUDIT/journal-original.json" \
    "$AUDIT/journal-restoring-request.json" <<'JS'
const fs = require('node:fs');
const { advanceJournal } = require('./sre/recovery/journal.js');

const resource = JSON.parse(
  fs.readFileSync(process.argv[2], 'utf8')
);

const journal = JSON.parse(resource.data['journal.json']);

resource.data['journal.json'] = JSON.stringify(
  advanceJournal(journal, 'RESTORING')
);

delete resource.metadata.managedFields;

fs.writeFileSync(
  process.argv[3],
  JSON.stringify(resource, null, 2) + '\n'
);
JS

  assert_expired_lease

  k replace \
    -f "$AUDIT/journal-restoring-request.json" \
    -o json > "$AUDIT/journal-restoring.json"

else

  cp "$AUDIT/journal-original.json" \
    "$AUDIT/journal-restoring.json"

fi

assert_recovery_state() {

  assert_expired_lease || return 1

  local expected_rv

  expected_rv=$(jq -er '.metadata.resourceVersion' \
    "$AUDIT/journal-restoring.json") || return 1

  k get configmap sre-recovery-journal -o json |
    jq -e \
      --arg rv "$expected_rv" \
      --arg owner "$OWNER" '
        .metadata.resourceVersion == $rv
        and (
          .data["journal.json"] | fromjson |
          .phase == "RESTORING"
          and .owner == $owner
        )
      ' >/dev/null || return 1

}

echo "========== RESTAURACION DETERMINISTA =========="

assert_recovery_state

case "$SCENARIO" in

  configuration-error|insufficient-evidence)

    k --request-timeout=20s \
      set env deployment/app-sre \
      "PGHOST=$ORIGINAL_HOST" \
      --containers=app

    k rollout status deployment/app-sre \
      --timeout=180s
    ;;

  postgres-unavailable)

    k --request-timeout=20s \
      scale statefulset/postgres \
      --replicas="$ORIGINAL_REPLICAS"

    k rollout status statefulset/postgres \
      --timeout=180s

    k wait --for=condition=Ready \
      pod/postgres-0 --timeout=180s
    ;;

esac

assert_recovery_state

echo "========== VALIDACION INFRAESTRUCTURA =========="

k get deployment app-sre -o json |
  jq -e --arg host "$ORIGINAL_HOST" '
    .spec.replicas == 1
    and .status.readyReplicas == 1
    and any(
      .spec.template.spec.containers[];
      .name == "app" and
      any(.env[]; .name == "PGHOST" and .value == $host)
    )
  '

k get statefulset postgres -o json |
  jq -e '
    .spec.replicas == 1
    and .status.readyReplicas == 1
  '

k get pvc data-postgres-0 -o json |
  jq -e '.status.phase == "Bound"'

assert_recovery_state

node sre/lock/lease.js status \
  > "$AUDIT/lease-final.json"

node sre/recovery/journal.js status \
  > "$AUDIT/journal-final.json"

(
  cd "$AUDIT"
  sha256sum ./*.json > SHA256SUMS
  sha256sum -c SHA256SUMS
)

echo "PASS: Infraestructura restaurada"
echo "PENDING: Verificacion funcional y cierre administrativo"
echo "Artefactos: $AUDIT"
