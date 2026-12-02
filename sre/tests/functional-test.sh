#!/usr/bin/env bash

set -Eeuo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:18080}"
MODE="${1:-}"
ARTIFACT_DIR="${ARTIFACT_DIR:-sre-artifacts}"

mkdir -p "$ARTIFACT_DIR"

BASELINE="$ARTIFACT_DIR/baseline.json"
BODY=$(mktemp)

trap 'rm -f "$BODY"' EXIT

request() {
  local method="$1"
  local path="$2"
  local payload="${3:-}"

  local args=(
    --silent
    --show-error
    --connect-timeout 5
    --max-time 15
    --output "$BODY"
    --write-out '%{http_code}'
    --request "$method"
  )

  if [[ -n "$payload" ]]; then
    args+=(
      --header 'Content-Type: application/json'
      --data "$payload"
    )
  fi

  HTTP_CODE=$(curl "${args[@]}" \
    "${BASE_URL}${path}") || HTTP_CODE="000"
}

case "$MODE" in

  seed)
    NAME="sre-$(date -u +%Y%m%dT%H%M%SZ)-$$"

    PAYLOAD=$(jq -nc \
      --arg name "$NAME" \
      '{name:$name,quantity:42}')

    request POST /api/items "$PAYLOAD"

    if [[ "$HTTP_CODE" != "201" ]]; then
      echo "ERROR: Creacion fallida HTTP $HTTP_CODE"
      exit 1
    fi

    jq -e --arg name "$NAME" '
      (.id | type == "number") and
      .name == $name and
      .quantity == 42
    ' "$BODY" >/dev/null

    cp "$BODY" "$BASELINE"

    echo "Registro de referencia creado"
    cat "$BASELINE"
    echo
    ;;

  baseline|incident|recovery)

    if [[ ! -s "$BASELINE" ]]; then
      echo "ERROR: No existe baseline.json"
      exit 2
    fi

    ITEM_ID=$(jq -er '.id' "$BASELINE")

    request GET "/api/items/${ITEM_ID}"

    MATCH=false

    if [[ "$HTTP_CODE" == "200" ]] &&
      jq -e --slurpfile expected "$BASELINE" \
        '. == $expected[0]' "$BODY" >/dev/null 2>&1; then
      MATCH=true
    fi

    jq -n \
      --arg phase "$MODE" \
      --arg timestamp "$(date -u +%FT%TZ)" \
      --arg path "/api/items/${ITEM_ID}" \
      --arg code "$HTTP_CODE" \
      --argjson matches "$MATCH" \
      --rawfile response "$BODY" \
      '{
        phase: $phase,
        timestamp: $timestamp,
        method: "GET",
        path: $path,
        http_status: ($code | tonumber),
        matches_baseline: $matches,
        response: (
          try ($response | fromjson)
          catch null
        )
      }' > "$ARTIFACT_DIR/${MODE}.json"

    cat "$ARTIFACT_DIR/${MODE}.json"

    if [[ "$MODE" == "incident" ]]; then
      [[ "$HTTP_CODE" == "503" ]] &&
        jq -e '
          .error == "DATABASE_OPERATION_FAILED" and
          .dependency == "postgresql"
        ' "$BODY" >/dev/null
    else
      [[ "$HTTP_CODE" == "200" && "$MATCH" == "true" ]]
    fi
    ;;

  *)
    echo "Uso: $0 seed|baseline|incident|recovery"
    exit 2
    ;;
esac
