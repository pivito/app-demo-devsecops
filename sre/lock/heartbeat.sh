#!/usr/bin/env bash

set -Eeuo pipefail
set +x
umask 077

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)

OWNER="${1:?Indica el propietario}"
STATE_DIR="${2:?Indica el directorio de estado}"
PARENT_PID="${3:?Indica el PID del supervisor}"

INTERVAL="${SRE_HEARTBEAT_INTERVAL:-30}"

[[ "$INTERVAL" =~ ^[0-9]+$ ]]
[[ "$INTERVAL" -ge 1 && "$INTERVAL" -le 30 ]]
[[ "$PARENT_PID" =~ ^[1-9][0-9]*$ ]]

mkdir -p "$STATE_DIR"

LOG="$STATE_DIR/heartbeat.log"
FAILED="$STATE_DIR/heartbeat.failed"
READY="$STATE_DIR/heartbeat.ready"

STOP=false
SLEEP_PID=""

log() {
  printf '%s | %s\n' \
    "$(date -u +%FT%TZ)" "$*" >> "$LOG"
}

stop() {
  STOP=true

  if [[ -n "$SLEEP_PID" ]]; then
    kill "$SLEEP_PID" 2>/dev/null || true
  fi
}

fail() {
  log "ERROR: $*"
  printf '%s\n' "$*" > "$FAILED"
  exit 1
}

trap stop TERM INT

rm -f "$FAILED" "$READY"

if ! kill -0 "$PARENT_PID" 2>/dev/null; then
  fail "Supervisor no disponible"
fi

if ! node "$ROOT/sre/lock/lease.js" \
  assert-owner "$OWNER" >> "$LOG" 2>&1; then

  fail "No se pudo validar el propietario"

fi

touch "$READY"

log "Heartbeat iniciado: owner=$OWNER interval=$INTERVAL"

while [[ "$STOP" == false ]]; do

  sleep "$INTERVAL" &
  SLEEP_PID=$!

  wait "$SLEEP_PID" || true

  SLEEP_PID=""

  if [[ "$STOP" == true ]]; then
    break
  fi

  if ! kill -0 "$PARENT_PID" 2>/dev/null; then
    fail "Supervisor desaparecido"
  fi

  if ! node "$ROOT/sre/lock/lease.js" \
    renew "$OWNER" >> "$LOG" 2>&1; then

    fail "No se pudo renovar el Lease"

  fi

  log "RENEW_OK"

done

log "Heartbeat detenido"
