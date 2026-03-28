#!/usr/bin/env bash
# deploy-production.sh — push a versioned release to the production server.
#
# Required environment variables (injected from GitHub Secrets):
#   DEPLOY_VERSION            git SHA of the build being deployed
#   PRODUCTION_HOST           user@hostname of the production server
#   PRODUCTION_DEPLOY_KEY     SSH private key (base64-encoded or raw PEM)
#   PRODUCTION_DEPLOY_PATH    absolute path on the production server
#   DATABASE_URL              production PostgreSQL connection string
#   REDIS_URL                 production Redis connection string
#
# This script is structurally identical to deploy-staging.sh.
# The separation exists so production-specific guards (e.g. backup steps,
# additional health checks, different service names) can diverge safely.
#
# Rollback: kept last 3 releases on disk. Run scripts/rollback.sh
#           with TARGET_ENV=production to revert.
# ─────────────────────────────────────────────────────────────────────────────
set +x
set -euo pipefail

# ── Validation ────────────────────────────────────────────────────────────────
: "${DEPLOY_VERSION:?DEPLOY_VERSION must be set}"
: "${PRODUCTION_HOST:?PRODUCTION_HOST must be set}"
: "${PRODUCTION_DEPLOY_KEY:?PRODUCTION_DEPLOY_KEY must be set}"
: "${PRODUCTION_DEPLOY_PATH:?PRODUCTION_DEPLOY_PATH must be set}"
: "${DATABASE_URL:?DATABASE_URL must be set}"
: "${REDIS_URL:?REDIS_URL must be set}"

RELEASES_TO_KEEP=3
RELEASE_DIR="${PRODUCTION_DEPLOY_PATH}/releases/${DEPLOY_VERSION}"
CURRENT_LINK="${PRODUCTION_DEPLOY_PATH}/current"
PREVIOUS_LINK="${PRODUCTION_DEPLOY_PATH}/previous"
SERVICE_NAME="heatmap-server"

echo "[deploy-production] version=${DEPLOY_VERSION}"
echo "[deploy-production] target=${PRODUCTION_HOST}:${PRODUCTION_DEPLOY_PATH}"

# ── SSH key ───────────────────────────────────────────────────────────────────
SSH_KEY_FILE="$(mktemp)"
trap 'rm -f "${SSH_KEY_FILE}"' EXIT

if echo "${PRODUCTION_DEPLOY_KEY}" | grep -q "BEGIN"; then
  printf '%s\n' "${PRODUCTION_DEPLOY_KEY}" > "${SSH_KEY_FILE}"
else
  echo "${PRODUCTION_DEPLOY_KEY}" | base64 -d > "${SSH_KEY_FILE}"
fi
chmod 600 "${SSH_KEY_FILE}"

SSH_OPTS=(
  -i "${SSH_KEY_FILE}"
  -o StrictHostKeyChecking=no
  -o BatchMode=yes
  -o ConnectTimeout=15
)

ssh_run() {
  ssh "${SSH_OPTS[@]}" "${PRODUCTION_HOST}" "$@"
}

rsync_to() {
  rsync -az --delete \
    -e "ssh ${SSH_OPTS[*]}" \
    "$@"
}

# ── Pre-deploy: record current "previous" pointer for rollback ────────────────
echo "[deploy-production] recording previous release pointer..."
ssh_run "
  if [ -L ${CURRENT_LINK} ]; then
    ln -sfn \$(readlink ${CURRENT_LINK}) ${PREVIOUS_LINK}
    echo \"Previous release: \$(readlink ${PREVIOUS_LINK})\"
  fi
"

# ── Create release directory ──────────────────────────────────────────────────
echo "[deploy-production] creating release directory..."
ssh_run "mkdir -p ${RELEASE_DIR}/dist ${RELEASE_DIR}/pkg"

# ── Sync artifacts ────────────────────────────────────────────────────────────
echo "[deploy-production] syncing server dist..."
rsync_to server/dist/               "${PRODUCTION_HOST}:${RELEASE_DIR}/dist/"

echo "[deploy-production] syncing wasm pkg..."
rsync_to packages/engine-wasm/pkg/  "${PRODUCTION_HOST}:${RELEASE_DIR}/pkg/"

scp "${SSH_OPTS[@]}" server/package.json "${PRODUCTION_HOST}:${RELEASE_DIR}/"

echo "${DEPLOY_VERSION}" | ssh "${SSH_OPTS[@]}" "${PRODUCTION_HOST}" \
  "cat > ${RELEASE_DIR}/VERSION"

# ── Write .env ────────────────────────────────────────────────────────────────
echo "[deploy-production] writing .env..."
ssh_run "cat > ${RELEASE_DIR}/.env" << ENV
PORT=3000
NODE_ENV=production
DATABASE_URL=${DATABASE_URL}
REDIS_URL=${REDIS_URL}
ENV

# ── DB migration ─────────────────────────────────────────────────────────────
echo "[deploy-production] running DB migration..."
ssh_run "cd ${RELEASE_DIR} && DATABASE_URL=${DATABASE_URL} node dist/db/migrate.js 2>&1 | sed 's/postgres:\/\/[^@]*@/postgres:\/\/*****@/g'"

# ── Atomic symlink swap ───────────────────────────────────────────────────────
echo "[deploy-production] swapping current symlink..."
ssh_run "ln -sfn ${RELEASE_DIR} ${CURRENT_LINK}"

# ── Zero-downtime restart (graceful) ─────────────────────────────────────────
# Send SIGUSR2 (pm2-style graceful reload) first; fall back to restart.
echo "[deploy-production] reloading ${SERVICE_NAME}..."
ssh_run "sudo systemctl reload-or-restart ${SERVICE_NAME} && sleep 3 && sudo systemctl is-active --quiet ${SERVICE_NAME}"
echo "[deploy-production] service is running."

# ── Prune old releases ────────────────────────────────────────────────────────
echo "[deploy-production] pruning old releases (keeping last ${RELEASES_TO_KEEP})..."
ssh_run "
  ls -1dt ${PRODUCTION_DEPLOY_PATH}/releases/*/ 2>/dev/null \
    | tail -n +$((RELEASES_TO_KEEP + 1)) \
    | xargs -r rm -rf
  echo 'Remaining releases:'
  ls -1 ${PRODUCTION_DEPLOY_PATH}/releases/ | tail -n ${RELEASES_TO_KEEP}
"

echo "[deploy-production] done. version=${DEPLOY_VERSION}"
