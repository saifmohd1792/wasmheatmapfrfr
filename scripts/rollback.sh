#!/usr/bin/env bash
# rollback.sh — revert to a previous release on staging or production.
#
# Can be run:
#   A) Automatically by CI (post-deploy health-check failure).
#   B) Manually by an engineer.
#
# Required environment variables:
#   TARGET_ENV              "staging" or "production"
#   DEPLOY_VERSION          SHA of the FAILED deploy (used to identify it in logs)
#
# For staging:
#   STAGING_HOST, STAGING_DEPLOY_KEY, STAGING_DEPLOY_PATH
#
# For production:
#   PRODUCTION_HOST, PRODUCTION_DEPLOY_KEY, PRODUCTION_DEPLOY_PATH
#
# Optional:
#   ROLLBACK_TO_VERSION     specific SHA to roll back to (default: previous release)
#
# Strategy:
#   Each deploy preserves the last 3 releases on disk:
#     /opt/heatmap/releases/<sha1>/    ← oldest kept
#     /opt/heatmap/releases/<sha2>/    ← one before current
#     /opt/heatmap/releases/<sha3>/    ← current (symlinked by "current")
#
#   Rollback resolves the release to target, swaps the symlink atomically, and
#   restarts the service.  The failed release is NOT deleted so it can be
#   inspected post-mortem.
# ─────────────────────────────────────────────────────────────────────────────
set +x
set -euo pipefail

# ── Resolve env-specific config ───────────────────────────────────────────────
: "${TARGET_ENV:?TARGET_ENV must be 'staging' or 'production'}"
: "${DEPLOY_VERSION:?DEPLOY_VERSION (failed SHA) must be set}"

case "${TARGET_ENV}" in
  staging)
    : "${STAGING_HOST:?STAGING_HOST must be set for staging rollback}"
    : "${STAGING_DEPLOY_KEY:?STAGING_DEPLOY_KEY must be set}"
    : "${STAGING_DEPLOY_PATH:?STAGING_DEPLOY_PATH must be set}"
    REMOTE_HOST="${STAGING_HOST}"
    REMOTE_KEY="${STAGING_DEPLOY_KEY}"
    DEPLOY_PATH="${STAGING_DEPLOY_PATH}"
    SERVICE_NAME="heatmap-server"
    ;;
  production)
    : "${PRODUCTION_HOST:?PRODUCTION_HOST must be set for production rollback}"
    : "${PRODUCTION_DEPLOY_KEY:?PRODUCTION_DEPLOY_KEY must be set}"
    : "${PRODUCTION_DEPLOY_PATH:?PRODUCTION_DEPLOY_PATH must be set}"
    REMOTE_HOST="${PRODUCTION_HOST}"
    REMOTE_KEY="${PRODUCTION_DEPLOY_KEY}"
    DEPLOY_PATH="${PRODUCTION_DEPLOY_PATH}"
    SERVICE_NAME="heatmap-server"
    ;;
  *)
    echo "[rollback] ERROR: TARGET_ENV must be 'staging' or 'production'" >&2
    exit 1
    ;;
esac

echo "[rollback] environment=${TARGET_ENV}"
echo "[rollback] failed version=${DEPLOY_VERSION}"

# ── SSH key ───────────────────────────────────────────────────────────────────
SSH_KEY_FILE="$(mktemp)"
trap 'rm -f "${SSH_KEY_FILE}"' EXIT

if echo "${REMOTE_KEY}" | grep -q "BEGIN"; then
  printf '%s\n' "${REMOTE_KEY}" > "${SSH_KEY_FILE}"
else
  echo "${REMOTE_KEY}" | base64 -d > "${SSH_KEY_FILE}"
fi
chmod 600 "${SSH_KEY_FILE}"

SSH_OPTS=(
  -i "${SSH_KEY_FILE}"
  -o StrictHostKeyChecking=no
  -o BatchMode=yes
  -o ConnectTimeout=15
)

ssh_run() {
  ssh "${SSH_OPTS[@]}" "${REMOTE_HOST}" "$@"
}

# ── Resolve target release ────────────────────────────────────────────────────
if [[ -n "${ROLLBACK_TO_VERSION:-}" ]]; then
  TARGET_DIR="${DEPLOY_PATH}/releases/${ROLLBACK_TO_VERSION}"
  echo "[rollback] rolling back to explicit version: ${ROLLBACK_TO_VERSION}"
else
  # Default: pick the most recent release that is NOT the failed one.
  TARGET_DIR="$(ssh_run "
    ls -1dt ${DEPLOY_PATH}/releases/*/ 2>/dev/null \
      | grep -v '${DEPLOY_VERSION}' \
      | head -n 1 \
      | sed 's|/$||'
  ")"

  if [[ -z "${TARGET_DIR}" ]]; then
    echo "[rollback] ERROR: no previous release found to roll back to." >&2
    echo "[rollback] Available releases:" >&2
    ssh_run "ls -1 ${DEPLOY_PATH}/releases/ 2>/dev/null" >&2
    exit 1
  fi

  echo "[rollback] rolling back to: ${TARGET_DIR}"
fi

# ── Verify the target release directory exists ────────────────────────────────
ssh_run "
  if [ ! -d '${TARGET_DIR}' ]; then
    echo 'ERROR: target release directory not found: ${TARGET_DIR}' >&2
    exit 1
  fi
"

# ── Atomic symlink swap ───────────────────────────────────────────────────────
echo "[rollback] swapping current symlink..."
ssh_run "ln -sfn ${TARGET_DIR} ${DEPLOY_PATH}/current"
echo "[rollback] current → ${TARGET_DIR}"

# ── Restart service ───────────────────────────────────────────────────────────
echo "[rollback] restarting ${SERVICE_NAME}..."
ssh_run "sudo systemctl restart ${SERVICE_NAME} && sleep 2 && sudo systemctl is-active --quiet ${SERVICE_NAME}"
echo "[rollback] service restarted successfully."

# ── Report ────────────────────────────────────────────────────────────────────
ROLLBACK_VERSION="$(basename "${TARGET_DIR}")"
echo "[rollback] done."
echo "[rollback] reverted from ${DEPLOY_VERSION} → ${ROLLBACK_VERSION}"
echo "::warning title=Rollback::${TARGET_ENV} rolled back from ${DEPLOY_VERSION} to ${ROLLBACK_VERSION}"
