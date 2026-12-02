#!/usr/bin/env bash

set -Eeuo pipefail
set +x

umask 077

NAMESPACE="sre-lab"
SERVICE_ACCOUNT="sre-evidence-reader"

OUTPUT="${1:?Indica la ruta del kubeconfig}"

TMP_DIR=$(mktemp -d)

trap 'rm -rf "$TMP_DIR"' EXIT

kubectl config view \
  --minify \
  --flatten \
  --raw \
  -o json |
  jq -e '.clusters[0].cluster |
    {
      server: .server,
      "certificate-authority-data":
        ."certificate-authority-data"
    } |
    select(
      .server != null and
      ."certificate-authority-data" != null
    )' > "$TMP_DIR/cluster.json"

kubectl create token "$SERVICE_ACCOUNT" \
  -n "$NAMESPACE" \
  --duration=1h > "$TMP_DIR/token"

jq -n \
  --slurpfile cluster "$TMP_DIR/cluster.json" \
  --rawfile token "$TMP_DIR/token" \
  --arg namespace "$NAMESPACE" \
  '{
    apiVersion: "v1",
    kind: "Config",
    clusters: [
      {
        name: "devsecops",
        cluster: $cluster[0]
      }
    ],
    users: [
      {
        name: "sre-evidence-reader",
        user: {
          token: ($token | rtrimstr("\n"))
        }
      }
    ],
    contexts: [
      {
        name: "sre-readonly",
        context: {
          cluster: "devsecops",
          user: "sre-evidence-reader",
          namespace: $namespace
        }
      }
    ],
    "current-context": "sre-readonly"
  }' > "$TMP_DIR/kubeconfig"

install -m 600 "$TMP_DIR/kubeconfig" "$OUTPUT"

echo "Kubeconfig restringido generado"
