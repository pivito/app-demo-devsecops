#!/usr/bin/env bash

set -Eeuo pipefail
set +x

NAMESPACE="sre-lab"

if ! kubectl get secret postgres-app \
  -n "$NAMESPACE" >/dev/null 2>&1; then

  openssl rand -hex 32 | tr -d '\n' |
    kubectl create secret generic postgres-app \
      -n "$NAMESPACE" \
      --from-file=password=/dev/stdin
fi

PASSWORD=$(kubectl get secret postgres-app \
  -n "$NAMESPACE" \
  -o jsonpath='{.data.password}' | base64 -d)

if [[ ! "$PASSWORD" =~ ^[a-f0-9]{64}$ ]]; then
  echo "ERROR: Formato de credencial inesperado"
  exit 1
fi

trap 'unset PASSWORD' EXIT

{
  cat <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'sre_app'
  ) THEN
    CREATE ROLE sre_app LOGIN;
  END IF;
END
$$;
SQL

  printf "ALTER ROLE sre_app PASSWORD '%s';\n" "$PASSWORD"

  cat <<'SQL'
ALTER ROLE sre_app
  NOSUPERUSER
  NOCREATEDB
  NOCREATEROLE
  NOREPLICATION
  NOBYPASSRLS;

GRANT sre_api TO sre_app;

GRANT CONNECT ON DATABASE sre_inventory TO sre_app;
SQL

} | kubectl exec -i -n "$NAMESPACE" postgres-0 -- \
  psql -X -q \
    -v ON_ERROR_STOP=1 \
    -U sre_admin \
    -d sre_inventory

echo "Usuario sre_app configurado correctamente"
