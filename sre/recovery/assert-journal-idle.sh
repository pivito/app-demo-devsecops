#!/usr/bin/env bash

set -Eeuo pipefail
set +x

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

SNAPSHOT=$(
  node "$ROOT/sre/recovery/journal.js" status
)

if ! jq -e '
  .journal.phase == "IDLE"
  and .journal.owner == null
  and .journal.run_id == null
  and .journal.recovery_verified == false
' <<< "$SNAPSHOT" >/dev/null; then

  echo "ERROR: RECOVERY_JOURNAL_NOT_IDLE" >&2

  jq '{
    uid,
    resource_version,
    phase: .journal.phase,
    owner: .journal.owner,
    run_id: .journal.run_id
  }' <<< "$SNAPSHOT" >&2

  exit 1

fi

jq -e '
  (.uid | type == "string" and length > 0)
  and
  (.resource_version | type == "string" and length > 0)
' <<< "$SNAPSHOT" >/dev/null

printf '%s\n' "$SNAPSHOT"
