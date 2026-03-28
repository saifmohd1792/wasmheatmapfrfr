#!/usr/bin/env bash
# smoke-test.sh — verify a deployed environment is healthy before CI marks
#                 a deploy as successful (or triggers a rollback).
#
# Required:
#   TARGET_URL    base URL of the environment to test
#                 (e.g. https://staging.example.com)
#
# Checks performed:
#   1. GET /healthz            → 200 + JSON body with {"status":"ok"}
#   2. GET /healthz version    → body contains "version" field (proves new code)
#   3. POST /api/collect       → 400 (wrong payload, but server is alive)
#   4. Response-time guard     → /healthz must respond in < 2 s
#
# Exit codes:
#   0  all checks passed
#   1  one or more checks failed (CI will trigger rollback)
# ─────────────────────────────────────────────────────────────────────────────
set +x
set -euo pipefail

: "${TARGET_URL:?TARGET_URL must be set (e.g. https://staging.example.com)}"

# Strip trailing slash.
BASE_URL="${TARGET_URL%/}"

PASS=0
FAIL=0
MAX_RETRIES=5
RETRY_DELAY=6   # seconds; 5 retries × 6 s = 30 s max wait on startup

# ── Helpers ───────────────────────────────────────────────────────────────────
check() {
  local name="$1" result="$2" expected="$3"
  if [[ "${result}" == *"${expected}"* ]]; then
    echo "  [PASS] ${name}"
    PASS=$((PASS + 1))
  else
    echo "  [FAIL] ${name}"
    echo "         expected to contain: ${expected}"
    echo "         got: ${result}"
    FAIL=$((FAIL + 1))
  fi
}

http_get() {
  curl -sf --max-time 10 "$@"
}

# ── Wait for service to be reachable ─────────────────────────────────────────
echo "[smoke-test] waiting for ${BASE_URL}/healthz to respond..."
for i in $(seq 1 ${MAX_RETRIES}); do
  if http_get "${BASE_URL}/healthz" > /dev/null 2>&1; then
    echo "[smoke-test] service is up (attempt ${i}/${MAX_RETRIES})"
    break
  fi
  if [[ "${i}" -eq "${MAX_RETRIES}" ]]; then
    echo "[smoke-test] FAIL: service did not become reachable after ${MAX_RETRIES} attempts" >&2
    exit 1
  fi
  echo "[smoke-test] not yet reachable, retrying in ${RETRY_DELAY}s... (${i}/${MAX_RETRIES})"
  sleep "${RETRY_DELAY}"
done

echo ""
echo "[smoke-test] running checks against ${BASE_URL}"
echo "─────────────────────────────────────────────"

# ── Check 1: /healthz returns 200 with status:ok ─────────────────────────────
HEALTH_BODY="$(http_get "${BASE_URL}/healthz")"
check "/healthz status field"  "${HEALTH_BODY}" '"status":"ok"'

# ── Check 2: /healthz returns a version field ────────────────────────────────
check "/healthz version field" "${HEALTH_BODY}" '"version"'

# ── Check 3: response-time guard ─────────────────────────────────────────────
START_NS=$(date +%s%N)
http_get "${BASE_URL}/healthz" > /dev/null
END_NS=$(date +%s%N)
ELAPSED_MS=$(( (END_NS - START_NS) / 1000000 ))

if [[ "${ELAPSED_MS}" -lt 2000 ]]; then
  echo "  [PASS] /healthz response time (${ELAPSED_MS}ms < 2000ms)"
  PASS=$((PASS + 1))
else
  echo "  [FAIL] /healthz response time too slow: ${ELAPSED_MS}ms (limit: 2000ms)"
  FAIL=$((FAIL + 1))
fi

# ── Check 4: /api/collect reachable (expects 400 for empty body, not 5xx) ────
COLLECT_STATUS="$(curl -sf -o /dev/null -w '%{http_code}' \
  --max-time 10 \
  -X POST \
  -H "Content-Type: application/json" \
  -d '{}' \
  "${BASE_URL}/api/collect" 2>/dev/null || true)"

if [[ "${COLLECT_STATUS}" == "400" || "${COLLECT_STATUS}" == "401" ]]; then
  echo "  [PASS] /api/collect reachable (HTTP ${COLLECT_STATUS})"
  PASS=$((PASS + 1))
else
  echo "  [FAIL] /api/collect returned unexpected status: ${COLLECT_STATUS} (expected 400 or 401)"
  FAIL=$((FAIL + 1))
fi

# ── Summary ───────────────────────────────────────────────────────────────────
echo "─────────────────────────────────────────────"
echo "[smoke-test] results: ${PASS} passed, ${FAIL} failed"
echo "::notice title=Smoke tests::${PASS} passed, ${FAIL} failed against ${BASE_URL}"

if [[ "${FAIL}" -gt 0 ]]; then
  echo "[smoke-test] FAIL — triggering rollback" >&2
  exit 1
fi

echo "[smoke-test] all checks passed."
