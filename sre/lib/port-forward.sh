#!/usr/bin/env bash

stop_forward() {

  if [[ -n "${PF_PID:-}" ]]; then

    echo "PORT_FORWARD_STOP: PID=$PF_PID"

    kill -TERM "$PF_PID" 2>/dev/null || true

    wait "$PF_PID" 2>/dev/null || true

    PF_PID=""

  fi

  local listeners

  for ((attempt=0; attempt<10; attempt++)); do

    listeners=$(ss -H -ltn "sport = :$PORT") || return 1

    if [[ -z "$listeners" ]]; then
      return 0
    fi

    sleep 1

  done

  echo "ERROR: PORT_STILL_OCCUPIED: $PORT" >&2

  return 1
}

start_forward() {

  stop_forward || return 1

  local log_file

  log_file=$(mktemp \
    "$ARTIFACT_DIR/port-forward.XXXXXX.log") || return 1

  kubectl "${KUBE_ARGS[@]}" \
    --namespace "$NAMESPACE" \
    port-forward \
    --address 127.0.0.1 \
    service/app-sre "$PORT:$SERVICE_PORT" \
    > "$log_file" 2>&1 &

  PF_PID=$!

  echo "PORT_FORWARD_START: PID=$PF_PID PORT=$PORT"

  for ((attempt=0; attempt<30; attempt++)); do

    if ! kill -0 "$PF_PID" 2>/dev/null; then

      echo "ERROR: PORT_FORWARD_PROCESS_EXITED" >&2

      cat "$log_file" >&2

      stop_forward || true

      return 1

    fi

    if grep -Fq \
      "Forwarding from 127.0.0.1:$PORT" "$log_file" &&
      curl -fsS --max-time 2 \
        "$BASE_URL/health" >/dev/null 2>&1; then

      echo "PORT_FORWARD_READY: PID=$PF_PID"

      return 0

    fi

    sleep 1

  done

  echo "ERROR: PORT_FORWARD_TIMEOUT" >&2

  cat "$log_file" >&2

  stop_forward || true

  return 1
}
