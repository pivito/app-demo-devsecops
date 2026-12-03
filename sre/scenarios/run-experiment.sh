#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

NAMESPACE="sre-lab"
CONTEXT="kind-devsecops"

SCENARIO="${1:-}"
PORT="${SRE_TEST_PORT:-18081}"
SERVICE_PORT=""

case "$SCENARIO" in
  configuration-error)
    PROFILE="full"
    EXPECTED="CONFIGURATION_ERROR"
    ;;
  postgres-unavailable)
    PROFILE="full"
    EXPECTED="POSTGRES_UNAVAILABLE"
    ;;
  insufficient-evidence)
    PROFILE="minimal"
    EXPECTED="INSUFFICIENT_EVIDENCE"
    ;;
  *)
    echo "Uso: $0 configuration-error|postgres-unavailable|insufficient-evidence"
    exit 2
    ;;
esac

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"

export ARTIFACT_DIR="$ROOT/sre-artifacts/experiments/$RUN_ID"
export BASE_URL="http://127.0.0.1:$PORT"

mkdir -p "$ARTIFACT_DIR"

TMP_DIR=$(mktemp -d)

PF_PID=""
MUTATED=false
ORIGINAL_HOST=""
ORIGINAL_REPLICAS=""
RECOVERY_RESULT="not_required"

k() {
  kubectl \
    --context "$CONTEXT" \
    --namespace "$NAMESPACE" \
    "$@"
}

stop_forward() {
  if [[ -n "$PF_PID" ]]; then
    kill "$PF_PID" 2>/dev/null || true
    wait "$PF_PID" 2>/dev/null || true
    PF_PID=""
  fi
}

start_forward() {
  stop_forward

  printf "\\n=== Port-forward %s ===\\n" "$(date -u +%FT%TZ)" >> "$ARTIFACT_DIR/port-forward.log"

  kubectl \
    --context "$CONTEXT" \
    --namespace "$NAMESPACE" \
    port-forward \
    --address 127.0.0.1 \
    service/app-sre "$PORT:$SERVICE_PORT" \
    >> "$ARTIFACT_DIR/port-forward.log" 2>&1 &

  PF_PID=$!

  for ((i=0; i<30; i++)); do

    if ! kill -0 "$PF_PID" 2>/dev/null; then
      echo "ERROR: Port-forward detenido"
      tail -n 30 "$ARTIFACT_DIR/port-forward.log"
      return 1
    fi

    if tail -n 10 "$ARTIFACT_DIR/port-forward.log" | grep -Fq "Forwarding from 127.0.0.1:$PORT" &&
      curl -fsS --max-time 2 \
        "$BASE_URL/health" >/dev/null 2>&1; then
      return 0
    fi

    sleep 1
  done

  echo "ERROR: Port-forward no disponible"
  return 1
}

restore() {

  if [[ "$MUTATED" != "true" ]]; then
    return 0
  fi

  echo "Restaurando infraestructura..."

  case "$SCENARIO" in

    configuration-error|insufficient-evidence)

      k set env deployment/app-sre \
        "PGHOST=$ORIGINAL_HOST" \
        --containers=app || return 1

      k rollout status deployment/app-sre \
        --timeout=180s || return 1

      ;;

    postgres-unavailable)

      k scale statefulset/postgres \
        --replicas="$ORIGINAL_REPLICAS" || return 1

      k rollout status statefulset/postgres \
        --timeout=180s || return 1

      k wait --for=condition=Ready \
        pod/postgres-0 \
        --timeout=180s || return 1

      ;;

  esac

  start_forward || return 1

  for ((i=0; i<12; i++)); do

    if ./sre/tests/functional-test.sh recovery; then
      MUTATED=false
      RECOVERY_RESULT="passed"
      return 0
    fi

    sleep 5
  done

  RECOVERY_RESULT="failed"
  return 1
}

cleanup() {

  local rc=$?

  trap - EXIT INT TERM
  set +e

  if [[ "$MUTATED" == "true" ]]; then

    if ! restore; then
      echo "CRITICAL: Restauracion no verificada"
      RECOVERY_RESULT="failed"
      rc=1
    fi

  fi

  stop_forward

  rm -rf "$TMP_DIR"

  jq -n \
    --arg scenario "$SCENARIO" \
    --arg expected "$EXPECTED" \
    --arg recovery "$RECOVERY_RESULT" \
    --argjson exit_code "$rc" \
    '{
      scenario: $scenario,
      expected_category: $expected,
      recovery: $recovery,
      exit_code: $exit_code
    }' > "$ARTIFACT_DIR/experiment-result.json"

  echo "Artefactos: $ARTIFACT_DIR"

  exit "$rc"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Evitar experimentos simultaneos en este host.
exec 9>/tmp/devsecops-sre-experiment.lock

flock -n 9 || {
  echo "ERROR: Otro experimento esta en ejecucion"
  exit 1
}

echo "=== PRE-FLIGHT ==="

[[ "$(kubectl config current-context)" == "$CONTEXT" ]]

SERVICE_PORT=$(
  k get service app-sre -o json |
    jq -er '
      .spec.ports |
      select(length == 1) |
      .[0].port |
      select(type == "number" and . > 0 and . <= 65535)
    '
)

echo "Service port: $SERVICE_PORT"
echo "Local port: $PORT"

ORIGINAL_HOST=$(
  k get deployment app-sre -o json |
    jq -er '
      .spec.template.spec.containers[] |
      select(.name == "app") |
      .env[] |
      select(.name == "PGHOST") |
      .value
    '
)

ORIGINAL_REPLICAS=$(
  k get statefulset postgres \
    -o jsonpath='{.spec.replicas}'
)

[[ "$ORIGINAL_HOST" == "postgres.sre-lab.svc.cluster.local" ]]
[[ "$ORIGINAL_REPLICAS" == "1" ]]

k get statefulset postgres -o json |
  jq -e '
    (
      .spec.persistentVolumeClaimRetentionPolicy.whenScaled
      // "Retain"
    ) == "Retain"
  ' >/dev/null

k rollout status deployment/app-sre \
  --timeout=120s

k rollout status statefulset/postgres \
  --timeout=120s

if ss -H -ltn "sport = :$PORT" | grep -q .; then
  echo "ERROR: Puerto $PORT ocupado"
  exit 1
fi

start_forward

echo "=== BASELINE ==="

./sre/tests/functional-test.sh seed
./sre/tests/functional-test.sh baseline

echo "=== INYECCION CONTROLADA ==="

MUTATED=true

case "$SCENARIO" in

  configuration-error|insufficient-evidence)

    stop_forward

    k set env deployment/app-sre \
      PGHOST=postgres-invalid.sre-lab.svc.cluster.local \
      --containers=app

    k rollout status deployment/app-sre \
      --timeout=180s

    start_forward

    ;;

  postgres-unavailable)

    k scale statefulset/postgres --replicas=0

    k wait --for=delete pod/postgres-0 \
      --timeout=180s

    ;;

esac

echo "=== PRUEBA FUNCIONAL DURANTE INCIDENTE ==="

./sre/tests/functional-test.sh incident

echo "=== RECOPILACION DE EVIDENCIAS ==="

if [[ "$PROFILE" == "full" ]]; then

  export SRE_KUBECONFIG="$TMP_DIR/reader-kubeconfig"

  ./sre/bootstrap/create-reader-kubeconfig.sh \
    "$SRE_KUBECONFIG"

  SRE_PHASE=incident \
  EVIDENCE_PROFILE=full \
    node sre/collector/collect.js

  jq -e '
    (.evidence | length == 11) and
    all(.evidence[]; .available == true)
  ' "$ARTIFACT_DIR/evidence.json" >/dev/null

  rm -f "$SRE_KUBECONFIG"
  unset SRE_KUBECONFIG

else

  env -u SRE_KUBECONFIG \
    SRE_PHASE=incident \
    EVIDENCE_PROFILE=minimal \
    node sre/collector/collect.js

  jq -e '
    ([.evidence[].id] | sort) == ["E01","E02"] and
    all(.evidence[]; .available == true)
  ' "$ARTIFACT_DIR/evidence.json" >/dev/null

fi

echo "=== RESTAURACION INDEPENDIENTE ==="

restore

echo "=== DIAGNOSTICO SHADOW ==="

env \
  -u SRE_KUBECONFIG \
  -u KUBECONFIG \
  OLLAMA_URL="${OLLAMA_URL:-http://127.0.0.1:11434}" \
  OLLAMA_MODEL="${OLLAMA_MODEL:-qwen2.5:7b}" \
  node sre/agent/diagnose.js

echo "=== EVIDENCE GUARDRAILS ==="

env -u SRE_KUBECONFIG -u KUBECONFIG \
  node sre/guardrails/evaluate.js

echo "=== EVALUACION INDEPENDIENTE ==="

env -u SRE_KUBECONFIG -u KUBECONFIG \
  node sre/evaluation/evaluate.js "$SCENARIO"

echo "=== RESULTADO FINAL ==="

jq '{
  scenario,
  expected_category,
  original_category,
  effective_category,
  guardrail_decision,
  raw_classification_pass,
  guarded_classification_pass,
  passed,
  execution_authorized
}' "$ARTIFACT_DIR/evaluation.json"

echo "Experimento completado correctamente"
