#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

CONTEXT="kind-devsecops"
NAMESPACE="sre-lab"
SERVER="https://devsecops-control-plane:6443"
DURATION="${TOKEN_DURATION:-1h}"

OUTPUT_DIR="${1:?Indica el directorio de salida}"

mkdir -p "$OUTPUT_DIR"
chmod 700 "$OUTPUT_DIR"

TMP_DIR=$(mktemp -d)

trap 'rm -rf "$TMP_DIR"' EXIT

kubectl --context "$CONTEXT" \
  config view --minify --flatten --raw -o json |
  jq -er '
    .clusters[0].cluster |
    ."certificate-authority-data" |
    select(type == "string" and length > 0)
  ' > "$TMP_DIR/ca"

generate_config() {

  local account="$1"
  local filename="$2"

  kubectl --context "$CONTEXT" \
    -n "$NAMESPACE" \
    create token "$account" \
    --duration="$DURATION" \
    > "$TMP_DIR/token"

  jq -n \
    --arg server "$SERVER" \
    --arg account "$account" \
    --arg namespace "$NAMESPACE" \
    --rawfile ca "$TMP_DIR/ca" \
    --rawfile token "$TMP_DIR/token" \
    '{
      apiVersion: "v1",
      kind: "Config",
      clusters: [{
        name: "devsecops",
        cluster: {
          server: $server,
          "certificate-authority-data": ($ca | rtrimstr("\n"))
        }
      }],
      users: [{
        name: $account,
        user: {
          token: ($token | rtrimstr("\n"))
        }
      }],
      contexts: [{
        name: $account,
        context: {
          cluster: "devsecops",
          user: $account,
          namespace: $namespace
        }
      }],
      "current-context": $account
    }' > "$TMP_DIR/config"

  install -m 600 \
    "$TMP_DIR/config" \
    "$OUTPUT_DIR/$filename"

  rm -f "$TMP_DIR/token" "$TMP_DIR/config"

  echo "Generado: $filename"
}

generate_config \
  sre-experiment-operator \
  operator.kubeconfig

generate_config \
  sre-evidence-reader \
  reader.kubeconfig

echo "Kubeconfigs generados correctamente"
echo "Duracion solicitada: $DURATION"
