#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

OWNER="journal-lifecycle-$(date +%s)-$$"

export ARTIFACT_DIR="$ROOT/sre-artifacts/journal-tests/$OWNER"
export BASE_URL="${BASE_URL:-http://127.0.0.1:18083}"

mkdir -p "$ARTIFACT_DIR"

HB_PID=""

lock() {
  node sre/lock/lease.js "$@"
}

journal() {
  node sre/recovery/journal.js "$@"
}

k() {
  kubectl \
    --context kind-devsecops \
    --namespace sre-lab \
    "$@"
}

cleanup() {

  local rc=$?

  trap - EXIT INT TERM
  set +e

  if [[ -n "$HB_PID" ]]; then
    kill "$HB_PID" 2>/dev/null
    wait "$HB_PID" 2>/dev/null
  fi

  if [[ "$rc" -ne 0 ]]; then

    echo "ERROR: Prueba interrumpida"

    lock status
    journal status

    echo "No se liberara automaticamente un Lease pendiente"

  fi

  echo "Artefactos: $ARTIFACT_DIR"

  exit "$rc"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

assert_owner() {

  kill -0 "$HB_PID"

  [[ ! -e "$ARTIFACT_DIR/heartbeat.failed" ]]

  lock assert-owner "$OWNER" >/dev/null
}

echo "========== PRE-FLIGHT =========="

lock status |
  jq -e '.state == "FREE"'

journal status |
  jq -e '.journal.phase == "IDLE"'

curl -fsS --max-time 10 "$BASE_URL/health" |
  jq -e '.status == "UP"'

curl -fsS --max-time 10 "$BASE_URL/health/db" |
  jq -e '.status == "UP"'

echo "========== ADQUIRIR LEASE =========="

lock acquire "$OWNER" |
  tee "$ARTIFACT_DIR/acquired.json"

echo "========== INICIAR HEARTBEAT =========="

SUPERVISOR=$BASHPID

SRE_HEARTBEAT_INTERVAL=5 \
  ./sre/lock/heartbeat.sh \
  "$OWNER" "$ARTIFACT_DIR" "$SUPERVISOR" &

HB_PID=$!

for ((i=0; i<20; i++)); do

  if [[ -f "$ARTIFACT_DIR/heartbeat.ready" ]]; then
    break
  fi

  kill -0 "$HB_PID"

  sleep 1

done

[[ -f "$ARTIFACT_DIR/heartbeat.ready" ]]

assert_owner

echo "========== BASELINE REAL =========="

cp sre-artifacts/reference-item.json \
  "$ARTIFACT_DIR/reference-item.json"

./sre/tests/functional-test.sh baseline

HOST=$(
  k get deployment app-sre -o json |
    jq -er '
      .spec.template.spec.containers[]
      | select(.name == "app")
      | .env[]
      | select(.name == "PGHOST")
      | .value
    '
)

REPLICAS=$(
  k get statefulset postgres \
    -o jsonpath='{.spec.replicas}'
)

jq -n \
  --arg run "$OWNER" \
  --arg host "$HOST" \
  --argjson replicas "$REPLICAS" \
  --slurpfile ref "$ARTIFACT_DIR/reference-item.json" \
  '{
    run_id: $run,
    scenario: "configuration-error",
    original_state: {
      postgres_hostname: $host,
      postgres_replicas: $replicas
    },
    reference_item: $ref[0]
  }' > "$ARTIFACT_DIR/prepare-input.json"

echo "========== PREPARED =========="

assert_owner

journal prepare \
  "$OWNER" \
  "$ARTIFACT_DIR/prepare-input.json" |
  tee "$ARTIFACT_DIR/prepared.json"

echo "========== MUTATION_PENDING =========="

assert_owner

journal advance "$OWNER" MUTATION_PENDING |
  tee "$ARTIFACT_DIR/mutation-pending.json"

echo "========== RECHAZAR RESET INSEGURO =========="

if OUTPUT=$(journal reset "$OWNER" 2>&1); then

  echo "FAIL: Reset inseguro permitido"
  exit 1

else

  echo "$OUTPUT"

  grep -Fq 'UNSAFE_JOURNAL_RESET' <<< "$OUTPUT"

fi

echo "========== RESTORING =========="

# No se inyecta ninguna incidencia.
# Simulamos una mutacion de resultado incierto.

assert_owner

journal advance "$OWNER" RESTORING |
  tee "$ARTIFACT_DIR/restoring.json"

echo "========== RECUPERACION FUNCIONAL =========="

./sre/tests/functional-test.sh recovery

echo "========== RECOVERY_VERIFIED =========="

assert_owner

journal advance \
  "$OWNER" \
  RECOVERY_VERIFIED \
  "$ARTIFACT_DIR/recovery.json" |
  tee "$ARTIFACT_DIR/recovery-verified.json"

jq -e '
  .phase == "RECOVERY_VERIFIED"
  and .recovery_verified == true
' "$ARTIFACT_DIR/recovery-verified.json"

echo "========== ARCHIVAR ESTADO =========="

journal status \
  > "$ARTIFACT_DIR/verified-status.json"

echo "========== RESET SEGURO =========="

assert_owner

journal reset "$OWNER" |
  tee "$ARTIFACT_DIR/reset.json"

echo "========== DETENER HEARTBEAT =========="

kill "$HB_PID"
wait "$HB_PID"

HB_PID=""

echo "========== LIBERAR LEASE =========="

lock release "$OWNER" |
  tee "$ARTIFACT_DIR/released.json"

echo "========== VALIDACION FINAL =========="

lock status |
  jq -e '.state == "FREE"'

journal status |
  jq -e '.journal.phase == "IDLE"'

echo "PASS: Ciclo completo del Journal sin mutaciones"
