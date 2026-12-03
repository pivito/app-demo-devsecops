#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

export ARTIFACT_DIR="${1:?Indica el directorio de artefactos}"

SCENARIO="${2:?Indica el escenario}"

case "$SCENARIO" in
  configuration-error|postgres-unavailable|insufficient-evidence)
    ;;
  *)
    echo "ERROR: Escenario no soportado"
    exit 2
    ;;
esac

for FILE in \
  baseline.json \
  incident.json \
  recovery.json \
  evidence.json \
  reference-item.json \
  experiment-result.json \
  journal-recovery-verified.json \
  journal-reset.json \
  lease-released.json
do

  test -s "$ARTIFACT_DIR/$FILE"

done

jq -e --arg scenario "$SCENARIO" '
  .scenario == $scenario
  and .recovery == "passed"
  and .exit_code == 0
' "$ARTIFACT_DIR/experiment-result.json"

jq -e '
  .phase == "RECOVERY_VERIFIED"
  and .recovery_verified == true
' "$ARTIFACT_DIR/journal-recovery-verified.json"

jq -e '.phase == "IDLE"' \
  "$ARTIFACT_DIR/journal-reset.json"

jq -e '.state == "FREE"' \
  "$ARTIFACT_DIR/lease-released.json"

unset KUBECONFIG
unset SRE_KUBECONFIG
unset SRE_OPERATOR_KUBECONFIG

export OLLAMA_URL="${OLLAMA_URL:-http://127.0.0.1:11434}"
export OLLAMA_MODEL="${OLLAMA_MODEL:-qwen2.5:7b}"

echo "=== SHADOW AGENT ==="

node sre/agent/diagnose.js

echo "=== GUARDRAILS ==="

node sre/guardrails/evaluate.js

echo "=== EVALUATION ==="

node sre/evaluation/evaluate.js "$SCENARIO"

echo "=== FINAL RESULT ==="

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
