#!/usr/bin/env bash
# deploy-staging.sh — push a versioned release to the staging server.
#
# Required environment variables (injected from GitHub Secrets):
#   DEPLOY_VERSION        git SHA of the build being deployed
#   STAGING_HOST          user@hostname of the staging server
#   STAGING_DEPLOY_KEY    SSH private key (base64-encoded or raw PEM)
#   STAGING_DEPLOY_PATH   absolute path on the staging server (e.g. /opt/heatmap)
#   DATABASE_URL          staging PostgreSQL connection string
#   REDIS_URL             staging Redis connection string (optional)
#
# The script:
#   1. Writes the SSH key to a temp file (deleted on EXIT).
#   2. Syncs server/dist/ + packages/engine-wasm/pkg/ to a versioned release dir.
#   3. Updates the "current" symlink atomically.
#   4. Restarts the service.
#   5. Prunes old releases — keeps only the last 3.
#
# No secrets are ever echoed; set +x is enforced throughout.
# ─────────────────────────────────────────────────────────────────────────────
set +x   # NEVER print commands — would expose env vars in CI logs
set -euo pipefail

# ── Validation ────────────────────────────────────────────────────────────────
: "${DEPLOY_VERSION:?DEPLOY_VERSION must be set}"
: "${STAGING_HOST:?STAGING_HOST must be set}"
: "${STAGING_DEPLOY_KEY:?STAGING_DEPLOY_KEY must be set}"
: "${STAGING_DEPLOY_PATH:?STAGING_DEPLOY_PATH must be set}"
: "${DATABASE_URL:?DATABASE_URL must be set}"

REDIS_URL="${REDIS_URL:-redis://localhost:6379}"
RELEASES_TO_KEEP=3
RELEASE_DIR="${STAGING_DEPLOY_PATH}/releases/${DEPLOY_VERSION}"
CURRENT_LINK="${STAGING_DEPLOY_PATH}/current"
SERVICE_NAME="heatmap-server"

echo "[deploy-staging] version=${DEPLOY_VERSION}"
echo "[deploy-staging] target=${STAGING_HOST}:${STAGING_DEPLOY_PATH}"

# ── Write SSH key to a temp file ──────────────────────────────────────────────
SSH_KEY_FILE="$(mktemp)"
trap 'rm -f "${SSH_KEY_FILE}"' EXIT

# Accept either raw PEM or base64-encoded PEM.
if echo "${STAGING_DEPLOY_KEY}" | grep -q "BEGIN"; then
  printf '%s\n' "${STAGING_DEPLOY_KEY}" > "${SSH_KEY_FILE}"
else
  echo "${STAGING_DEPLOY_KEY}" | base64 -d > "${SSH_KEY_FILE}"
fi
chmod 600 "${SSH_KEY_FILE}"

SSH_OPTS=(
  -i "${SSH_KEY_FILE}"
  -o StrictHostKeyChecking=no
  -o BatchMode=yes
  -o ConnectTimeout=15
)

ssh_run() {
  ssh "${SSH_OPTS[@]}" "${STAGING_HOST}" "$@"
}

rsync_to() {
  rsync -az --delete \
    -e "ssh ${SSH_OPTS[*]}" \
    "$@"
}

# ── Create release directory on the server ────────────────────────────────────
echo "[deploy-staging] creating release directory..."
ssh_run "mkdir -p ${RELEASE_DIR}/dist ${RELEASE_DIR}/pkg"

# ── Sync compiled artifacts ───────────────────────────────────────────────────
echo "[deploy-staging] syncing server dist..."
rsync_to server/dist/               "${STAGING_HOST}:${RELEASE_DIR}/dist/"

echo "[deploy-staging] syncing wasm pkg..."
rsync_to packages/engine-wasm/pkg/  "${STAGING_HOST}:${RELEASE_DIR}/pkg/"

# Copy package.json so the server can read its own metadata.
scp "${SSH_OPTS[@]}" server/package.json "${STAGING_HOST}:${RELEASE_DIR}/"

# Write the version file so the /healthz endpoint can report it.
echo "${DEPLOY_VERSION}" | ssh "${SSH_OPTS[@]}" "${STAGING_HOST}" \
  "cat > ${RELEASE_DIR}/VERSION"

# ── Write .env on the server (never logged) ───────────────────────────────────
echo "[deploy-staging] writing .env..."
ssh_run "cat > ${RELEASE_DIR}/.env" << ENV
PORT=3000
NODE_ENV=staging
DATABASE_URL=${DATABASE_URL}
REDIS_URL=${REDIS_URL}
ENV

# ── Run DB migration ──────────────────────────────────────────────────────────
echo "[deploy-staging] running DB migration..."
ssh_run "cd ${RELEASE_DIR} && DATABASE_URL=${DATABASE_URL} node dist/db/migrate.js 2>&1 | sed 's/postgres:\/\/[^@]*@/postgres:\/\/*****@/g'"

# ── Atomic symlink swap ───────────────────────────────────────────────────────
echo "[deploy-staging] swapping current symlink..."
ssh_run "ln -sfn ${RELEASE_DIR} ${CURRENT_LINK}"

# ── Restart service ───────────────────────────────────────────────────────────
echo "[deploy-staging] restarting ${SERVICE_NAME}..."
ssh_run "sudo systemctl restart ${SERVICE_NAME} && sleep 2 && sudo systemctl is-active --quiet ${SERVICE_NAME}"
echo "[deploy-staging] service is running."

# ── Prune old releases (keep last N) ─────────────────────────────────────────
echo "[deploy-staging] pruning old releases (keeping last ${RELEASES_TO_KEEP})..."
ssh_run "
  ls -1dt ${STAGING_DEPLOY_PATH}/releases/*/ 2>/dev/null \
    | tail -n +$((RELEASES_TO_KEEP + 1)) \
    | xargs -r rm -rf
  echo 'Remaining releases:'
  ls -1 ${STAGING_DEPLOY_PATH}/releases/ | tail -n ${RELEASES_TO_KEEP}
"

echo "[deploy-staging] done. version=${DEPLOY_VERSION}"
