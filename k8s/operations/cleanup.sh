
#!/usr/bin/env bash
set -Eeuo pipefail

# ============================================================
# DevSecOps Lab - Ephemeral Environment Cleaner v6
# ============================================================

NAMESPACE="lab-test-api"
DRY_RUN="${DRY_RUN:-true}"
TARGET_NAME="${TARGET_NAME:-}"
SELECTOR="app.kubernetes.io/managed-by=jenkins-operations"

SA_DIR="/var/run/secrets/kubernetes.io/serviceaccount"
TOKEN_FILE="${SA_DIR}/token"
CA_FILE="${SA_DIR}/ca.crt"

API="https://${KUBERNETES_SERVICE_HOST:-}:${KUBERNETES_SERVICE_PORT_HTTPS:-443}"

ERRORS=0
TMP_FILES=()

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

register_error() {
  ERRORS=$((ERRORS + 1))
}

cleanup_tmp() {
  if (( ${#TMP_FILES[@]} > 0 )); then
    rm -f "${TMP_FILES[@]}"
  fi
}

trap cleanup_tmp EXIT

# ============================================================
# Validaciones y utilidades
# ============================================================

valid_timestamp() {
  local value="$1"
  local parsed

  [[ "$value" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || return 1

  parsed=$(date -u -d "$value" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null) || return 1

  [[ "$parsed" == "$value" ]]
}

is_expired() {
  local expires="$1"
  local expires_ts
  local now_ts

  valid_timestamp "$expires" || return 1

  expires_ts=$(date -u -d "$expires" +%s) || return 1
  now_ts=$(date -u +%s)

  (( now_ts >= expires_ts ))
}

valid_deployment() {
  local obj="$1"
  local name="$2"
  local owner
  local test_name
  local expires

  owner=$(jq -r '.metadata.labels["app.kubernetes.io/managed-by"] // ""' <<< "$obj")
  test_name=$(jq -r '.metadata.labels["devsecops.io/test-name"] // ""' <<< "$obj")
  expires=$(jq -r '.metadata.annotations["devsecops.io/expires-at"] // ""' <<< "$obj")

  [[ "$owner" == "jenkins-operations" ]] || return 1
  [[ -n "$test_name" ]] || return 1
  [[ "$name" == "app-$test_name" ]] || return 1
  [[ -n "$expires" ]] || return 1

  is_expired "$expires"
}

valid_service() {
  local obj="$1"
  local name="$2"
  local owner
  local selector

  owner=$(jq -r '.metadata.labels["app.kubernetes.io/managed-by"] // ""' <<< "$obj")
  selector=$(jq -r '.spec.selector.app // ""' <<< "$obj")

  [[ "$owner" == "jenkins-operations" ]] || return 1
  [[ "$selector" == "$name" ]] || return 1
}

# ============================================================
# Cliente HTTP Kubernetes
# ============================================================

# api_request METHOD PATH [BODY]
#
# Respuesta:
#   API_STATUS = código HTTP
#   API_BODY   = cuerpo de respuesta
#
# El código HTTP se inspecciona explícitamente para distinguir
# 404 de fallos de conexión, permisos y otros errores.

API_STATUS=""
API_BODY=""

api_request() {
  local method="$1"
  local path="$2"
  local body="${3:-}"
  local content_type="application/json"
  local response_file
  local status

  API_STATUS=""
  API_BODY=""

  if [[ "$method" == "PATCH" ]]; then
    content_type="application/merge-patch+json"
  fi

  response_file=$(mktemp)
  TMP_FILES+=("$response_file")

  local args=(
    --silent
    --show-error
    --connect-timeout 10
    --max-time 30
    --cacert "$CA_FILE"
    --header "Authorization: Bearer $TOKEN"
    --header "Content-Type: $content_type"
    --request "$method"
    --output "$response_file"
    --write-out '%{http_code}'
  )

  if [[ -n "$body" ]]; then
    args+=(--data "$body")
  fi

  if ! status=$(curl "${args[@]}" "${API}${path}"); then
    log "ERROR: Comunicación fallida con Kubernetes: $method $path"
    return 1
  fi

  API_STATUS="$status"
  API_BODY=$(cat "$response_file")
}

api_get() {
  local path="$1"

  api_request GET "$path" || return 1

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: GET $path devolvió HTTP $API_STATUS"
    log "$API_BODY"
    return 1
  fi
}

api_delete() {
  local resource="$1"
  local uid="$2"
  local rv="$3"
  local path="$4"
  local body

  body=$(jq -nc \
    --arg uid "$uid" \
    --arg rv "$rv" \
    '{
      apiVersion: "v1",
      kind: "DeleteOptions",
      preconditions: {
        uid: $uid,
        resourceVersion: $rv
      }
    }')

  api_request DELETE "$path" "$body" || return 1

  case "$API_STATUS" in
    200|202)
      log "Eliminación solicitada: $resource"
      ;;
    *)
      log "ERROR: No se pudo eliminar $resource (HTTP $API_STATUS)"
      log "$API_BODY"
      return 1
      ;;
  esac
}

# ============================================================
# Inicio
# ============================================================

log "=== Limpieza de entornos efímeros v6 ==="
log "Namespace: $NAMESPACE"
log "DRY_RUN: $DRY_RUN"
log "TARGET_NAME: ${TARGET_NAME:-todos los entornos elegibles}"

if [[ "$DRY_RUN" != "true" && "$DRY_RUN" != "false" ]]; then
  log "ERROR: DRY_RUN debe ser true o false"
  exit 1
fi

if [[ -n "$TARGET_NAME" &&
      ! "$TARGET_NAME" =~ ^app-[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
  log "ERROR: TARGET_NAME no es un nombre Kubernetes válido"
  exit 1
fi

for command in curl jq date kubectl; do
  if ! command -v "$command" >/dev/null 2>&1; then
    log "ERROR: Falta la herramienta $command"
    exit 1
  fi
done

if [[ ! -r "$TOKEN_FILE" || ! -r "$CA_FILE" ]]; then
  log "ERROR: Credenciales del ServiceAccount no disponibles"
  exit 1
fi

if [[ -z "${KUBERNETES_SERVICE_HOST:-}" ]]; then
  log "ERROR: KUBERNETES_SERVICE_HOST no está definido"
  exit 1
fi

TOKEN=$(cat "$TOKEN_FILE")

# ============================================================
# FASE 1 - Deployments caducados
# ============================================================

if ! DEPLOYMENTS=$(kubectl get deployments \
  -n "$NAMESPACE" \
  -l "$SELECTOR" \
  -o json); then
  log "ERROR: No se pudieron listar Deployments"
  exit 1
fi

while IFS= read -r NAME; do
  [[ -n "$NAME" ]] || continue

  if [[ -n "$TARGET_NAME" && "$NAME" != "$TARGET_NAME" ]]; then
    continue
  fi

  log "Evaluando Deployment: $NAME"

  DEPLOYMENT_PATH="/apis/apps/v1/namespaces/$NAMESPACE/deployments/$NAME"
  SERVICE_PATH="/api/v1/namespaces/$NAMESPACE/services/$NAME"

  if ! api_request GET "$DEPLOYMENT_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" == "404" ]]; then
    log "OMITIDO: Deployment desapareció: $NAME"
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: Deployment $NAME devolvió HTTP $API_STATUS"
    register_error
    continue
  fi

  DEPLOYMENT="$API_BODY"

  if ! valid_deployment "$DEPLOYMENT" "$NAME"; then
    log "OMITIDO: Deployment permanente, activo o sin metadatos válidos"
    continue
  fi

  EXPIRES=$(jq -r \
    '.metadata.annotations["devsecops.io/expires-at"]' \
    <<< "$DEPLOYMENT")

  DEPLOYMENT_UID=$(jq -r '.metadata.uid' <<< "$DEPLOYMENT")
  DEPLOYMENT_RV=$(jq -r '.metadata.resourceVersion' <<< "$DEPLOYMENT")

  # Obtener Service asociado

  if ! api_request GET "$SERVICE_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: Service $NAME no disponible (HTTP $API_STATUS)"
    register_error
    continue
  fi

  SERVICE="$API_BODY"

  if ! valid_service "$SERVICE" "$NAME"; then
    log "OMITIDO: Service no pertenece al entorno $NAME"
    continue
  fi

  SERVICE_UID=$(jq -r '.metadata.uid' <<< "$SERVICE")
  SERVICE_RV=$(jq -r '.metadata.resourceVersion' <<< "$SERVICE")

  log "CADUCADO: $NAME ($EXPIRES)"

  if [[ "$DRY_RUN" == "true" ]]; then
    log "SIMULACIÓN: Se eliminarían Deployment y Service $NAME"
    continue
  fi

  # Marcar el Service antes de eliminar el Deployment.
  # Si falla la segunda eliminación, la fase 2 podrá
  # recuperar el Service huérfano.

  PATCH=$(jq -nc \
    --arg uid "$SERVICE_UID" \
    --arg rv "$SERVICE_RV" \
    --arg expires "$EXPIRES" \
    '{
      metadata: {
        uid: $uid,
        resourceVersion: $rv,
        annotations: {
          "devsecops.io/cleanup-expires-at": $expires
        }
      }
    }')

  if ! api_request PATCH "$SERVICE_PATH" "$PATCH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: PATCH Service $NAME devolvió HTTP $API_STATUS"
    log "$API_BODY"
    register_error
    continue
  fi

  # Revalidar el Service después del PATCH

  if ! api_request GET "$SERVICE_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: No se pudo revalidar Service $NAME"
    register_error
    continue
  fi

  SERVICE="$API_BODY"

  CURRENT_UID=$(jq -r '.metadata.uid' <<< "$SERVICE")
  CURRENT_EXPIRES=$(jq -r \
    '.metadata.annotations["devsecops.io/cleanup-expires-at"] // ""' \
    <<< "$SERVICE")

  if [[ "$CURRENT_UID" != "$SERVICE_UID" ]] ||
     ! valid_service "$SERVICE" "$NAME" ||
     [[ "$CURRENT_EXPIRES" != "$EXPIRES" ]] ||
     ! is_expired "$CURRENT_EXPIRES"; then

    log "ERROR: Service cambió después del PATCH: $NAME"
    register_error
    continue
  fi

  SERVICE_RV=$(jq -r '.metadata.resourceVersion' <<< "$SERVICE")

  # Revalidar Deployment antes de eliminar

  if ! api_request GET "$DEPLOYMENT_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: Deployment $NAME no disponible antes de eliminar"
    register_error
    continue
  fi

  DEPLOYMENT="$API_BODY"

  CURRENT_UID=$(jq -r '.metadata.uid' <<< "$DEPLOYMENT")

  if [[ "$CURRENT_UID" != "$DEPLOYMENT_UID" ]] ||
     ! valid_deployment "$DEPLOYMENT" "$NAME"; then

    log "ERROR: Deployment cambió o dejó de estar caducado: $NAME"
    register_error
    continue
  fi

  DEPLOYMENT_RV=$(jq -r '.metadata.resourceVersion' <<< "$DEPLOYMENT")

  if ! api_delete "Deployment $NAME" \
    "$DEPLOYMENT_UID" "$DEPLOYMENT_RV" "$DEPLOYMENT_PATH"; then
    register_error
    continue
  fi

  # Volver a consultar Service y verificar identidad

  if ! api_request GET "$SERVICE_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: Service $NAME no disponible tras eliminar Deployment"
    register_error
    continue
  fi

  SERVICE="$API_BODY"

  CURRENT_UID=$(jq -r '.metadata.uid' <<< "$SERVICE")
  CURRENT_EXPIRES=$(jq -r \
    '.metadata.annotations["devsecops.io/cleanup-expires-at"] // ""' \
    <<< "$SERVICE")

  if [[ "$CURRENT_UID" != "$SERVICE_UID" ]] ||
     ! valid_service "$SERVICE" "$NAME" ||
     [[ "$CURRENT_EXPIRES" != "$EXPIRES" ]] ||
     ! is_expired "$CURRENT_EXPIRES"; then

    log "ERROR: Service modificado antes de eliminar: $NAME"
    register_error
    continue
  fi

  SERVICE_RV=$(jq -r '.metadata.resourceVersion' <<< "$SERVICE")

  if ! api_delete "Service $NAME" \
    "$SERVICE_UID" "$SERVICE_RV" "$SERVICE_PATH"; then
    register_error
    continue
  fi

done < <(jq -r '.items[].metadata.name' <<< "$DEPLOYMENTS")

# ============================================================
# FASE 2 - Recuperación de Services huérfanos
# ============================================================

if ! SERVICES=$(kubectl get services \
  -n "$NAMESPACE" \
  -l "$SELECTOR" \
  -o json); then
  log "ERROR: No se pudieron listar Services"
  exit 1
fi

while IFS= read -r NAME; do
  [[ -n "$NAME" ]] || continue

  if [[ -n "$TARGET_NAME" && "$NAME" != "$TARGET_NAME" ]]; then
    continue
  fi

  # El patrón de nombres limita la recuperación a
  # los entornos de prueba creados por Jenkins.

  [[ "$NAME" == app-test-* ]] || continue

  SERVICE_PATH="/api/v1/namespaces/$NAMESPACE/services/$NAME"
  DEPLOYMENT_PATH="/apis/apps/v1/namespaces/$NAMESPACE/deployments/$NAME"

  if ! api_request GET "$SERVICE_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" == "404" ]]; then
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: No se pudo consultar Service $NAME"
    register_error
    continue
  fi

  SERVICE="$API_BODY"

  if ! valid_service "$SERVICE" "$NAME"; then
    continue
  fi

  CLEANUP_EXPIRES=$(jq -r \
    '.metadata.annotations["devsecops.io/cleanup-expires-at"] // ""' \
    <<< "$SERVICE")

  if ! is_expired "$CLEANUP_EXPIRES"; then
    continue
  fi

  ORIGINAL_UID=$(jq -r '.metadata.uid' <<< "$SERVICE")

  # Distinguir Deployment inexistente de errores de API

  if ! api_request GET "$DEPLOYMENT_PATH"; then
    register_error
    continue
  fi

  case "$API_STATUS" in
    200)
      log "OMITIDO: Deployment todavía existe: $NAME"
      continue
      ;;
    404)
      log "Service huérfano detectado: $NAME"
      ;;
    *)
      log "ERROR: No se pudo verificar Deployment $NAME (HTTP $API_STATUS)"
      register_error
      continue
      ;;
  esac

  if [[ "$DRY_RUN" == "true" ]]; then
    log "SIMULACIÓN: Se eliminaría Service huérfano $NAME"
    continue
  fi

  # Revalidar el Service inmediatamente antes del borrado

  if ! api_request GET "$SERVICE_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" != "200" ]]; then
    log "ERROR: Service $NAME no disponible durante revalidación"
    register_error
    continue
  fi

  SERVICE="$API_BODY"

  CURRENT_UID=$(jq -r '.metadata.uid' <<< "$SERVICE")
  CURRENT_EXPIRES=$(jq -r \
    '.metadata.annotations["devsecops.io/cleanup-expires-at"] // ""' \
    <<< "$SERVICE")

  if [[ "$CURRENT_UID" != "$ORIGINAL_UID" ]] ||
     ! valid_service "$SERVICE" "$NAME" ||
     [[ "$CURRENT_EXPIRES" != "$CLEANUP_EXPIRES" ]] ||
     ! is_expired "$CURRENT_EXPIRES"; then

    log "ERROR: Service huérfano cambió durante la validación: $NAME"
    register_error
    continue
  fi

  # Verificar otra vez que el Deployment sigue ausente

  if ! api_request GET "$DEPLOYMENT_PATH"; then
    register_error
    continue
  fi

  if [[ "$API_STATUS" != "404" ]]; then
    log "OMITIDO: Deployment presente o consulta no concluyente: $NAME"
    if [[ "$API_STATUS" != "200" ]]; then
      register_error
    fi
    continue
  fi

  SERVICE_UID=$(jq -r '.metadata.uid' <<< "$SERVICE")
  SERVICE_RV=$(jq -r '.metadata.resourceVersion' <<< "$SERVICE")

  if ! api_delete "Service huérfano $NAME" \
    "$SERVICE_UID" "$SERVICE_RV" "$SERVICE_PATH"; then
    register_error
  fi

done < <(jq -r '.items[].metadata.name' <<< "$SERVICES")

# ============================================================
# Resultado final
# ============================================================

if (( ERRORS > 0 )); then
  log "ERROR: Limpieza finalizada con $ERRORS fallo(s)"
  exit 1
fi

log "=== Limpieza finalizada correctamente ==="
