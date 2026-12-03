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

MODE="${1:---check}"

case "$MODE" in
  --check|--initialize) ;;
  *) echo "ERROR: Modo no soportado"; exit 2 ;;
esac

[[ "$(kubectl config current-context)" == "$CONTEXT" ]]

k() {
  kubectl --context "$CONTEXT" \
    --namespace "$NAMESPACE" \
    --request-timeout=15s "$@"
}

echo "========== RUNTIME BOOTSTRAP =========="

LEASE=$(
  k get lease sre-experiment-lock \
    --ignore-not-found -o json
)

JOURNAL=$(
  k get configmap sre-recovery-journal \
    --ignore-not-found -o json
)

if [[ -n "$LEASE" && -n "$JOURNAL" ]]; then

  echo "PRESERVE: sre-experiment-lock"
  echo "PRESERVE: sre-recovery-journal"

  node sre/lock/lease.js status
  node sre/recovery/journal.js status

  echo "PASS: Recursos existentes conservados"

  exit 0

fi

if [[ -n "$LEASE" || -n "$JOURNAL" ]]; then

  echo "ERROR: RUNTIME_PARTIALLY_INITIALIZED"
  echo "Se requiere revision administrativa"

  exit 1

fi

echo "INFO: Ambos recursos estan ausentes"

if [[ "$MODE" == "--check" ]]; then

  k create --dry-run=server \
    -f k8s/sre/runtime/experiment-lock.yaml

  k create --dry-run=server \
    -f k8s/sre/runtime/recovery-journal.yaml

  echo "PASS: Inicializacion validada sin cambios"

  exit 0

fi

[[ "${SRE_CONFIRM_FRESH_RUNTIME:-}" == "sre-lab" ]] || {
  echo "ERROR: Falta confirmacion de inicializacion"
  exit 1
}

k create -f k8s/sre/runtime/experiment-lock.yaml

k create -f k8s/sre/runtime/recovery-journal.yaml

node sre/lock/lease.js status |
  jq -e '.state == "FREE"'

./sre/recovery/assert-journal-idle.sh

echo "PASS: Runtime inicializado"
