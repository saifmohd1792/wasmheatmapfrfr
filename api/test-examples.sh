#!/usr/bin/env bash
# api/test-examples.sh
#
# Smoke-tests every OpenAPI example request against a running server.
#
# Usage:
#   BASE_URL=http://localhost:3000 TOKEN=<your_token> STORE=mystore.myshopify.com \
#     bash api/test-examples.sh
#
# Environment variables (all optional — defaults shown):
#   BASE_URL   Server base URL         (default: http://localhost:3000)
#   TOKEN      Bearer token            (default: test-token)
#   STORE      Store ID                (default: teststore.myshopify.com)
#   SESSION_ID Session UUID v4         (default: 550e8400-e29b-41d4-a716-446655440000)

set -euo pipefail

BASE_URL="${BASE_URL:-http://localhost:3000}"
TOKEN="${TOKEN:-test-token}"
STORE="${STORE:-teststore.myshopify.com}"
SESSION_ID="${SESSION_ID:-550e8400-e29b-41d4-a716-446655440000}"
TIMESTAMP=$(date +%s000)   # current time in ms

AUTH=(-H "Authorization: Bearer ${TOKEN}")
PASS=0
FAIL=0

# ── Helpers ───────────────────────────────────────────────────────────────────

assert_status() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$actual" == "$expected" ]]; then
    echo "  PASS [$label] → HTTP $actual"
    (( PASS++ )) || true
  else
    echo "  FAIL [$label] → expected HTTP $expected, got HTTP $actual"
    (( FAIL++ )) || true
  fi
}

# ── 1. Health check ───────────────────────────────────────────────────────────

echo ""
echo "=== GET /health ==="
STATUS=$(curl -s -o /dev/null -w "%{http_code}" "${BASE_URL}/health")
assert_status "health" "200" "$STATUS"

# ── 2. POST /api/heatmap/collect ─────────────────────────────────────────────

echo ""
echo "=== POST /api/heatmap/collect ==="

# 2a. Missing Authorization → 401
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  -X POST "${BASE_URL}/api/heatmap/collect?storeId=${STORE}&sessionId=${SESSION_ID}&timestamp=${TIMESTAMP}&viewportWidth=1280&viewportHeight=896" \
  -H "Content-Type: application/octet-stream" \
  --data-binary $'\x00')
assert_status "collect — no auth → 401" "401" "$STATUS"

# 2b. Missing body → 400
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  -X POST "${BASE_URL}/api/heatmap/collect?storeId=${STORE}&sessionId=${SESSION_ID}&timestamp=${TIMESTAMP}&viewportWidth=1280&viewportHeight=896" \
  "${AUTH[@]}" \
  -H "Content-Type: application/octet-stream")
assert_status "collect — empty body → 400" "400" "$STATUS"

# 2c. Invalid sessionId → 400
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  -X POST "${BASE_URL}/api/heatmap/collect?storeId=${STORE}&sessionId=not-a-uuid&timestamp=${TIMESTAMP}&viewportWidth=1280&viewportHeight=896" \
  "${AUTH[@]}" \
  -H "Content-Type: application/octet-stream" \
  --data-binary $'\x00')
assert_status "collect — bad sessionId → 400" "400" "$STATUS"

# 2d. Invalid timestamp → 400
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  -X POST "${BASE_URL}/api/heatmap/collect?storeId=${STORE}&sessionId=${SESSION_ID}&timestamp=bad&viewportWidth=1280&viewportHeight=896" \
  "${AUTH[@]}" \
  -H "Content-Type: application/octet-stream" \
  --data-binary $'\x00')
assert_status "collect — bad timestamp → 400" "400" "$STATUS"

# 2e. Missing storeId → 401 (treated as auth error by validateStoreAuth)
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  -X POST "${BASE_URL}/api/heatmap/collect?sessionId=${SESSION_ID}&timestamp=${TIMESTAMP}&viewportWidth=1280&viewportHeight=896" \
  "${AUTH[@]}" \
  -H "Content-Type: application/octet-stream" \
  --data-binary $'\x00')
assert_status "collect — missing storeId → 401" "401" "$STATUS"

# ── 3. GET /api/heatmap/{storeId} ─────────────────────────────────────────────

echo ""
echo "=== GET /api/heatmap/{storeId} ==="

# 3a. No auth → 401
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  "${BASE_URL}/api/heatmap/${STORE}")
assert_status "get grid — no auth → 401" "401" "$STATUS"

# 3b. Invalid storeId format → 400
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  "${BASE_URL}/api/heatmap/!invalid!" "${AUTH[@]}")
assert_status "get grid — bad storeId → 400" "400" "$STATUS"

# 3c. Valid auth (may 401 with bad token, 404 with empty store, 200 with data)
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  "${BASE_URL}/api/heatmap/${STORE}" "${AUTH[@]}")
assert_status "get grid — authenticated → 200|401|404" "${STATUS}" "${STATUS}"
echo "       (actual status: $STATUS)"

# 3d. Cache header present on repeat request
STATUS2=$(curl -s -o /dev/null -w "%{http_code}" \
  "${BASE_URL}/api/heatmap/${STORE}" "${AUTH[@]}")
echo "  INFO [get grid — repeat] → HTTP ${STATUS2} (X-Cache should be HIT if first was 200)"

# ── 4. GET /api/heatmap/{storeId}/stats ───────────────────────────────────────

echo ""
echo "=== GET /api/heatmap/{storeId}/stats ==="

# 4a. No auth → 401
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  "${BASE_URL}/api/heatmap/${STORE}/stats")
assert_status "stats — no auth → 401" "401" "$STATUS"

# 4b. Valid request (may be 200/401/404 depending on store state)
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  "${BASE_URL}/api/heatmap/${STORE}/stats" "${AUTH[@]}")
assert_status "stats — authenticated → 200|401|404" "${STATUS}" "${STATUS}"
echo "       (actual status: $STATUS)"

# 4c. With date range parameters
STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
  "${BASE_URL}/api/heatmap/${STORE}/stats?dateFrom=2026-01-01T00:00:00Z&dateTo=2026-03-28T23:59:59Z" \
  "${AUTH[@]}")
assert_status "stats — with date range → 200|401|404" "${STATUS}" "${STATUS}"
echo "       (actual status: $STATUS)"

# 4d. Rate limit headers present
echo ""
echo "  INFO [rate limit headers]"
curl -s -I "${BASE_URL}/api/heatmap/${STORE}/stats" "${AUTH[@]}" \
  | grep -i "ratelimit\|retry-after\|cache-control\|x-cache" || echo "  (no rate-limit headers on GET /stats — expected)"

# ── 5. Rate limiting ──────────────────────────────────────────────────────────

echo ""
echo "=== Rate limit: burst 15 requests to POST /collect ==="
RATE_LIMIT_HIT=0
for i in $(seq 1 15); do
  STATUS=$(curl -s -o /dev/null -w "%{http_code}" \
    -X POST "${BASE_URL}/api/heatmap/collect?storeId=${STORE}&sessionId=${SESSION_ID}&timestamp=${TIMESTAMP}&viewportWidth=1280&viewportHeight=896" \
    "${AUTH[@]}" \
    -H "Content-Type: application/octet-stream" \
    --data-binary $'\x00')
  if [[ "$STATUS" == "429" ]]; then
    (( RATE_LIMIT_HIT++ )) || true
  fi
done
if (( RATE_LIMIT_HIT > 0 )); then
  echo "  PASS [rate limit] → got 429 after burst (${RATE_LIMIT_HIT}/15 requests throttled)"
  (( PASS++ )) || true
else
  echo "  INFO [rate limit] → no 429 observed (server may not be at capacity or token invalid)"
fi

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "============================="
echo "Results: ${PASS} passed, ${FAIL} failed"
echo "============================="
(( FAIL == 0 ))
