#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

NAMESPACE="sre-lab"
CONTEXT="kind-devsecops"

SCENARIO="${1:-}"
PORT="${SRE_TEST_PORT:-18084}"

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
    echo "ERROR: Escenario no soportado"
    exit 2
    ;;
esac

RUN_ID="${SRE_RUN_ID:-}"

if [[ -z "$RUN_ID" ]]; then
  RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$(cat /proc/sys/kernel/random/uuid)"
fi

if [[ ! "$RUN_ID" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$ ]]; then
  echo "ERROR: RUN_ID invalido"
  exit 2
fi

OWNER="sre-$RUN_ID"

export ARTIFACT_DIR="$ROOT/sre-artifacts/experiments/$RUN_ID"
export BASE_URL="http://127.0.0.1:$PORT"

mkdir -p "$ROOT/sre-artifacts/experiments"

if ! mkdir -- "$ARTIFACT_DIR"; then
  echo "ERROR: Directorio de ejecucion existente o inaccesible"
  exit 1
fi

echo "RUN_ID=$RUN_ID"
echo "ARTIFACT_DIR=$ARTIFACT_DIR"

TMP_DIR=$(mktemp -d)

PF_PID=""
HB_PID=""
LOCK_HELD=false
RECOVERY_RESULT="not_required"
ORIGINAL_HOST=""
ORIGINAL_REPLICAS=""
SERVICE_PORT=""

KUBE_ARGS=(--context "$CONTEXT")

if [[ -n "${SRE_OPERATOR_KUBECONFIG:-}" ]]; then
  KUBE_ARGS=(--kubeconfig "$SRE_OPERATOR_KUBECONFIG")
fi

k() {
  kubectl "${KUBE_ARGS[@]}" \
    --namespace "$NAMESPACE" "$@"
}

lock() {
  node sre/lock/lease.js "$@"
}

journal() {
  node sre/recovery/journal.js "$@"
}

assert_owner() {
  [[ "$LOCK_HELD" == true ]] || return 1
  [[ -n "$HB_PID" ]] || return 1
  kill -0 "$HB_PID" || return 1
  [[ ! -e "$ARTIFACT_DIR/heartbeat.failed" ]] || return 1
  lock assert-owner "$OWNER" >/dev/null || return 1
}

source "$ROOT/sre/lib/port-forward.sh"

stop_heartbeat() {
  if [[ -n "$HB_PID" ]]; then
    kill "$HB_PID" 2>/dev/null || true
    wait "$HB_PID" || return 1
    HB_PID=""
  fi
}

release_lock() {
  assert_owner || return 1

  ./sre/recovery/assert-journal-idle.sh \
    > "$ARTIFACT_DIR/journal-idle.json" || return 1

  stop_heartbeat || return 1

  lock release "$OWNER" \
    > "$ARTIFACT_DIR/lease-released.json" || return 1

  LOCK_HELD=false
}

restore() {

  assert_owner || return 1

  local snapshot phase

  snapshot=$(journal status) || return 1

  phase=$(jq -er '.journal.phase' <<< "$snapshot") || return 1

  case "$phase" in

    IDLE)
      return 0
      ;;

    PREPARED)
      journal reset "$OWNER" \
        > "$ARTIFACT_DIR/journal-cancelled.json" || return 1
      return 0
      ;;

    RECOVERY_VERIFIED)
      journal reset "$OWNER" \
        > "$ARTIFACT_DIR/journal-reset.json" || return 1
      RECOVERY_RESULT="passed"
      return 0
      ;;

    MUTATION_PENDING|INCIDENT_ACTIVE|RESTORING)
      ;;

    *)
      echo "ERROR: Fase no reconocida: $phase"
      return 1
      ;;

  esac

  jq -e --arg owner "$OWNER" \
    '.journal.owner == $owner' \
    <<< "$snapshot" >/dev/null || return 1

  ORIGINAL_HOST=$(jq -er \
    '.journal.original_state.postgres_hostname' \
    <<< "$snapshot") || return 1

  ORIGINAL_REPLICAS=$(jq -er \
    '.journal.original_state.postgres_replicas' \
    <<< "$snapshot") || return 1

  [[ "$ORIGINAL_HOST" == "postgres.sre-lab.svc.cluster.local" ]] || return 1
  [[ "$ORIGINAL_REPLICAS" == "1" ]] || return 1

  RECOVERY_RESULT="pending"

  if [[ "$phase" != "RESTORING" ]]; then

    assert_owner || return 1

    journal advance "$OWNER" RESTORING \
      > "$ARTIFACT_DIR/journal-restoring.json" || return 1

  fi

  echo "=== RESTAURACION DETERMINISTA ==="

  case "$SCENARIO" in

    configuration-error|insufficient-evidence)

      stop_forward || return 1

      assert_owner || return 1

      k --request-timeout=20s \
        set env deployment/app-sre \
        "PGHOST=$ORIGINAL_HOST" \
        --containers=app || return 1

      k rollout status deployment/app-sre \
        --timeout=180s || return 1

      ;;

    postgres-unavailable)

      assert_owner || return 1

      k --request-timeout=20s \
        scale statefulset/postgres \
        --replicas="$ORIGINAL_REPLICAS" || return 1

      k rollout status statefulset/postgres \
        --timeout=180s || return 1

      k wait --for=condition=Ready \
        pod/postgres-0 --timeout=180s || return 1

      ;;

  esac

  assert_owner || return 1

  start_forward || return 1

  for ((i=0; i<12; i++)); do

    assert_owner || return 1

    if ./sre/tests/functional-test.sh recovery; then

      assert_owner || return 1

      journal advance "$OWNER" \
        RECOVERY_VERIFIED \
        "$ARTIFACT_DIR/recovery.json" \
        > "$ARTIFACT_DIR/journal-recovery-verified.json" || return 1

      journal status \
        > "$ARTIFACT_DIR/journal-verified-status.json" || return 1

      assert_owner || return 1

      journal reset "$OWNER" \
        > "$ARTIFACT_DIR/journal-reset.json" || return 1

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

  if [[ "$LOCK_HELD" == true ]]; then

    if assert_owner && restore && release_lock; then

      echo "Cleanup: infraestructura verificada"

    else

      echo "CRITICAL: RECUPERACION SUPERVISADA NECESARIA"

      RECOVERY_RESULT="manual_recovery_required"
      rc=1

      lock status \
        > "$ARTIFACT_DIR/lease-pending.json"

      journal status \
        > "$ARTIFACT_DIR/journal-pending.json"

    fi

  fi

  stop_forward
  stop_heartbeat || true

  rm -rf "$TMP_DIR"

  jq -n \
    --arg run_id "$RUN_ID" \
    --arg owner "$OWNER" \
    --arg scenario "$SCENARIO" \
    --arg expected "$EXPECTED" \
    --arg recovery "$RECOVERY_RESULT" \
    --argjson exit_code "$rc" \
    '{
      run_id: $run_id,
      owner: $owner,
      scenario: $scenario,
      expected_category: $expected,
      recovery: $recovery,
      exit_code: $exit_code
    }' > "$ARTIFACT_DIR/experiment-result.json" || rc=1

  echo "Artefactos: $ARTIFACT_DIR"

  exit "$rc"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

echo "=== PRE-FLIGHT ==="

[[ "$PORT" =~ ^[0-9]{4,5}$ ]]
(( 10#$PORT >= 1024 && 10#$PORT <= 65535 ))

if ss -H -ltn "sport = :$PORT" | grep -q .; then
  echo "ERROR: Puerto ocupado: $PORT"
  exit 1
fi

lock status | jq -e '.state == "FREE"'

./sre/recovery/assert-journal-idle.sh \
  > "$ARTIFACT_DIR/journal-initial.json"

echo "=== ACQUIRE LEASE ==="

lock acquire "$OWNER" \
  > "$ARTIFACT_DIR/lease-acquired.json"

LOCK_HELD=true

echo "=== START HEARTBEAT ==="

SUPERVISOR=$BASHPID

./sre/lock/heartbeat.sh \
  "$OWNER" "$ARTIFACT_DIR" "$SUPERVISOR" &

HB_PID=$!

for ((i=0; i<20; i++)); do

  [[ ! -f "$ARTIFACT_DIR/heartbeat.ready" ]] || break

  kill -0 "$HB_PID"

  sleep 1

done

[[ -f "$ARTIFACT_DIR/heartbeat.ready" ]]

assert_owner

./sre/recovery/assert-journal-idle.sh >/dev/null

SERVICE_PORT=$(
  k get service app-sre -o json |
    jq -er '
      .spec.ports |
      select(length == 1) |
      .[0].port |
      select(type == "number" and . > 0 and . <= 65535)
    '
)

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

k rollout status deployment/app-sre --timeout=120s
k rollout status statefulset/postgres --timeout=120s

start_forward

echo "=== BASELINE ==="

assert_owner

./sre/tests/functional-test.sh seed
./sre/tests/functional-test.sh baseline

echo "=== READER PREFLIGHT ==="

if [[ "$PROFILE" == "full" ]]; then

  if [[ -z "${SRE_KUBECONFIG:-}" ]]; then

    if [[ -n "${SRE_OPERATOR_KUBECONFIG:-}" ]]; then
      echo "ERROR: Falta kubeconfig independiente del reader"
      exit 1
    fi

    export SRE_KUBECONFIG="$TMP_DIR/reader-kubeconfig"

    ./sre/bootstrap/create-reader-kubeconfig.sh \
      "$SRE_KUBECONFIG"

  fi

  READER_IDENTITY=$(
    kubectl --kubeconfig "$SRE_KUBECONFIG" \
      --request-timeout=10s \
      auth whoami -o json |
      jq -er '.status.userInfo.username'
  )

  [[ "$READER_IDENTITY" == \
    "system:serviceaccount:sre-lab:sre-evidence-reader" ]]

  [[ "$(
    kubectl --kubeconfig "$SRE_KUBECONFIG" \
      --request-timeout=10s \
      auth can-i list pods -n sre-lab
  )" == "yes" ]]

  READER_PERMISSION=$(
    kubectl --kubeconfig "$SRE_KUBECONFIG" \
      --request-timeout=10s \
      auth can-i patch deployments -n sre-lab || true
  )

  [[ "$READER_PERMISSION" == "no" ]]

  echo "PASS: Identidad y permisos del reader"

fi

echo "=== JOURNAL PREPARED ==="

jq -n \
  --arg run "$RUN_ID" \
  --arg scenario "$SCENARIO" \
  --arg host "$ORIGINAL_HOST" \
  --argjson replicas "$ORIGINAL_REPLICAS" \
  --slurpfile ref "$ARTIFACT_DIR/reference-item.json" \
  '{
    run_id: $run,
    scenario: $scenario,
    original_state: {
      postgres_hostname: $host,
      postgres_replicas: $replicas
    },
    reference_item: $ref[0]
  }' > "$ARTIFACT_DIR/journal-prepare-input.json"

assert_owner

journal prepare "$OWNER" \
  "$ARTIFACT_DIR/journal-prepare-input.json" \
  > "$ARTIFACT_DIR/journal-prepared.json"

echo "=== JOURNAL MUTATION_PENDING ==="

assert_owner

journal advance "$OWNER" MUTATION_PENDING \
  > "$ARTIFACT_DIR/journal-mutation-pending.json"

RECOVERY_RESULT="pending"

echo "=== CHAOS INJECTION ==="

case "$SCENARIO" in

  configuration-error|insufficient-evidence)

    stop_forward

    assert_owner

    k --request-timeout=20s \
      set env deployment/app-sre \
      PGHOST=postgres-invalid.sre-lab.svc.cluster.local \
      --containers=app

    k rollout status deployment/app-sre --timeout=180s

    start_forward

    ;;

  postgres-unavailable)

    assert_owner

    k --request-timeout=20s \
      scale statefulset/postgres --replicas=0

    k wait --for=delete pod/postgres-0 --timeout=180s

    ;;

esac

echo "=== INCIDENT FUNCTIONAL TEST ==="

assert_owner

./sre/tests/functional-test.sh incident

assert_owner

journal advance "$OWNER" INCIDENT_ACTIVE \
  > "$ARTIFACT_DIR/journal-incident-active.json"

echo "=== EVIDENCE COLLECTION ==="

if [[ "$PROFILE" == "full" ]]; then

  if [[ -z "${SRE_KUBECONFIG:-}" ]]; then

    if [[ -n "${SRE_OPERATOR_KUBECONFIG:-}" ]]; then
      echo "ERROR: Falta kubeconfig independiente del reader"
      exit 1
    fi

    export SRE_KUBECONFIG="$TMP_DIR/reader-kubeconfig"

    ./sre/bootstrap/create-reader-kubeconfig.sh \
      "$SRE_KUBECONFIG"

  fi

  SRE_PHASE=incident \
  EVIDENCE_PROFILE=full \
    node sre/collector/collect.js

  jq -e '
    (.evidence | length == 11) and
    all(.evidence[]; .available == true)
  ' "$ARTIFACT_DIR/evidence.json" >/dev/null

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

echo "=== RECOVERY ==="

restore

echo "=== RELEASE DISTRIBUTED LOCK ==="

release_lock

stop_forward

rm -f "$TMP_DIR/reader-kubeconfig"

unset SRE_KUBECONFIG

echo "PASS: Fase de infraestructura completada"

echo "ARTIFACT_DIR=$ARTIFACT_DIR"
