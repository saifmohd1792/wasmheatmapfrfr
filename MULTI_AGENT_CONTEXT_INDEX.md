# Multi-Agent Workflow - Complete Context Index

## Overview

This is a **complete system specification** for the **Wasm Heatmap Tracker** project, broken down into 6 independent agents with context documents and prompts.

### Documents in This Delivery

1. **Multi_Agent_Workflow_Prompts.docx** — 24 executable prompts (one per microtask)
2. **AGENT_1_CONTEXT.md** — Wasm Engine implementation guide (25 KB)
3. **AGENT_2_CONTEXT.md** — Pixel integration guide (22 KB)
4. **AGENTS_3_4_5_6_CONTEXT.md** — Dashboard, Backend, Testing, DevOps guides (39 KB)

**Total: 114 KB of specification + 28 KB prompts document**

---

## Agent Assignments

### Agent 1: Wasm Engine Implementation
**Language:** Rust → WebAssembly  
**Responsibility:** Core heatmap logic (grid, compression, docx generation)  
**Dependencies:** None (foundational)  
**Duration:** 1 week  
**Criticality:** 🔴 BLOCKING (all other agents depend on this)

**Microtasks:**
- 1.1 Initialize grid memory
- 1.2 Record click & move events
- 1.3 Serialize & compress grid data
- 1.4 Generate Docx reports

**Key Files:**
- `packages/engine-wasm/src/lib.rs` (entry point)
- `packages/engine-wasm/src/heatmap.rs` (grid logic)
- `packages/engine-wasm/src/compression.rs` (RLE + Zstd)
- `packages/engine-wasm/src/report.rs` (docx generation)

**Testing:** 54 unit tests (97% coverage)

---

### Agent 2: Pixel Integration & Event Handling
**Language:** TypeScript  
**Responsibility:** Shopify storefront pixel (event collection + transmission)  
**Dependencies:** Agent 1 (Wasm engine)  
**Duration:** 5 days  
**Criticality:** 🟠 HIGH (data collection depends on this)

**Microtasks:**
- 2.1 Setup pixel & subscribe to events
- 2.2 Handle interaction events
- 2.3 Throttle high-frequency events
- 2.4 Transmit data to backend

**Key Files:**
- `extensions/heatmap-pixel/src/index.ts` (setup + main handler)
- `extensions/heatmap-pixel/src/events.ts` (event routing)
- `extensions/heatmap-pixel/src/throttle.ts` (throttling logic)
- `extensions/heatmap-pixel/src/transmit.ts` (backend transmission)

**Testing:** 20 integration tests (90% coverage)

---

### Agent 3: Dashboard UI & Visualization
**Language:** TypeScript (React + Remix)  
**Responsibility:** Merchant admin dashboard (visualization + reporting)  
**Dependencies:** Agent 1 (Wasm docx), Agent 4 (backend API)  
**Duration:** 5 days  
**Criticality:** 🟠 HIGH (revenue-facing component)

**Microtasks:**
- 3.1 Render heatmap canvas overlay
- 3.2 Prepare report data
- 3.3 Trigger docx download

**Key Files:**
- `web/app/routes/app._index.tsx` (main dashboard)
- `web/app/routes/heatmap/canvas.tsx` (canvas rendering)
- `web/app/routes/heatmap/stats.tsx` (statistics panel)
- `web/app/routes/heatmap/report.tsx` (report generation)

**Testing:** 10 component tests (90% coverage)

---

### Agent 4: Backend API & Data Persistence
**Language:** TypeScript (Express.js or similar)  
**Responsibility:** Server-side API (data collection, serving, aggregation)  
**Dependencies:** Agent 2 (pixel transmits here)  
**Duration:** 5 days  
**Criticality:** 🟠 HIGH (data hub of the system)

**Microtasks:**
- 4.1 Receive & persist grid data
- 4.2 Fetch & reconstruct heatmap data
- 4.3 Calculate & serve statistics

**Key Files:**
- `server/routes/heatmap.ts` (API endpoints)
- `server/compression.ts` (decompression logic)
- `server/middleware/auth.ts` (authentication)
- `server/db/schema.sql` (database schema)

**Endpoints:**
- `POST /api/heatmap/collect` — Receive pixel data
- `GET /api/heatmap/{storeId}` — Fetch grid
- `GET /api/heatmap/{storeId}/stats` — Fetch statistics

**Testing:** 15 API tests (85% coverage)

---

### Agent 5: Testing & Quality Assurance
**Language:** TypeScript (Jest), Rust (cargo test), JavaScript (k6)  
**Responsibility:** Comprehensive test suites + performance validation  
**Dependencies:** All agents (tests after implementation)  
**Duration:** 1 week  
**Criticality:** 🟡 MEDIUM (quality gate, not blocking)

**Microtasks:**
- 5.1 Unit tests for Wasm engine (54 tests)
- 5.2 Integration tests (Pixel ↔ Wasm) (20 tests)
- 5.3 End-to-end workflow tests (5 tests)
- 5.4 Performance & load testing (benchmarks)

**Test Pyramid:**
```
        E2E (5 tests)
   Integration (20 tests)
       Unit (54 tests)
```

**Coverage Targets:**
- Unit: 97%
- Integration: 90%
- E2E: 70%

**Performance Targets:**
- `init_engine`: < 10 ms
- `record_click`: < 1 ms
- `get_grid_data`: < 50 ms
- `generate_docx`: < 500 ms
- Page load impact: < 100 ms

**Load Test:**
- 50 concurrent users
- 10 requests/second per store
- p95 latency < 500 ms

---

### Agent 6: Documentation & DevOps
**Language:** YAML (GitHub Actions), Markdown (docs), Bash (scripts)  
**Responsibility:** API docs, developer guides, CI/CD, deployment  
**Dependencies:** All agents (documentation after implementation)  
**Duration:** 3 days  
**Criticality:** 🟡 MEDIUM (enablement, not blocking)

**Microtasks:**
- 6.1 API documentation (OpenAPI/Swagger)
- 6.2 Developer setup guide (CONTRIBUTING.md)
- 6.3 CI/CD pipeline configuration
- 6.4 Deployment & operations guide

**Deliverables:**
- `api/openapi.yaml` (API spec + Swagger UI)
- `CONTRIBUTING.md` (30-minute setup guide)
- `.github/workflows/ci.yml` (GitHub Actions)
- `DEPLOYMENT.md` (deployment runbook)
- `Dockerfile` + `docker-compose.yml` (containerization)
- Monitoring setup (Datadog, CloudWatch, etc.)

---

## Execution Timeline

### Recommended Phase Approach

```
Week 1 (Foundation)
├─ Agent 1: All Wasm tasks (1.1–1.4)
└─ Agent 5: Unit tests (5.1)

Week 2-3 (Integration)
├─ Agent 2: Pixel tasks (2.1–2.4) [parallel]
├─ Agent 4: Backend tasks (4.1–4.3) [parallel]
├─ Agent 3: Dashboard tasks (3.1–3.3) [after 2 & 4]
└─ Agent 5: Integration tests (5.2)

Week 4-5 (Testing & Release)
├─ Agent 5: E2E + performance tests (5.3–5.4)
└─ Agent 6: Documentation & DevOps (6.1–6.4)
```

### Parallelization Strategy

| Phase | Agents | Parallelizable |
|-------|--------|---|
| Foundation | 1, 5 | Yes (5 waits for 1) |
| Integration | 2, 4 | Yes (independent) |
|  | 3 | No (depends on 2, 4) |
| Testing | 5 (continued) | Ongoing |
| Release | 6 | Independent |

---

## Context Document Structure

Each agent context document contains:

### 1. Executive Summary
Quick overview of the agent's role and criticality

### 2. System Architecture
How the agent fits into the overall dataflow and dependencies

### 3. Technical Foundation
Language, frameworks, key concepts

### 4. Core Specifications
Data types, function signatures, validation rules

### 5. Implementation Guide
Code examples, patterns, best practices

### 6. Error Handling
Error taxonomy, recovery strategies

### 7. Testing Strategy
Unit tests, integration tests, performance targets

### 8. Deployment & Configuration
Environment setup, configuration, deployment steps

### 9. Common Pitfalls & Solutions
Gotchas and how to avoid them

### 10. Checklist
Verification items before handoff

---

## Quick Reference: What Each Agent Needs

### Agent 1 (Wasm Engine)
**Read:** AGENT_1_CONTEXT.md  
**Required Knowledge:** Rust, WebAssembly, FFI, memory management  
**Key Deliverable:** `packages/engine-wasm/pkg/{.wasm, .js}`  
**Success Metrics:** 54 tests passing, 97% coverage, < 10ms latency

### Agent 2 (Pixel Integration)
**Read:** AGENT_2_CONTEXT.md  
**Required Knowledge:** TypeScript, Shopify API, event handling, HTTP  
**Key Deliverable:** `extensions/heatmap-pixel/src/index.ts`  
**Success Metrics:** 20 tests passing, pixel loads in < 100ms, data transmits on unload

### Agent 3 (Dashboard)
**Read:** AGENTS_3_4_5_6_CONTEXT.md (first section)  
**Required Knowledge:** React, Remix, Canvas API, TypeScript  
**Key Deliverable:** `web/app/routes/app._index.tsx`  
**Success Metrics:** Canvas renders < 100ms, report generates < 2s, 90% test coverage

### Agent 4 (Backend)
**Read:** AGENTS_3_4_5_6_CONTEXT.md (second section)  
**Required Knowledge:** Node.js, Express, SQL, compression  
**Key Deliverable:** `server/routes/heatmap.ts`  
**Success Metrics:** 3 endpoints working, < 500ms latency, 85% test coverage

### Agent 5 (Testing)
**Read:** AGENTS_3_4_5_6_CONTEXT.md (third section)  
**Required Knowledge:** Jest, Playwright, k6, testing patterns  
**Key Deliverable:** Test suites + performance reports  
**Success Metrics:** 97% coverage, 50 VUs @ < 500ms p95, zero flaky tests

### Agent 6 (DevOps)
**Read:** AGENTS_3_4_5_6_CONTEXT.md (fourth section)  
**Required Knowledge:** GitHub Actions, Docker, Terraform, monitoring  
**Key Deliverable:** CI/CD pipeline + deployment runbook  
**Success Metrics:** All checks passing, < 10 min deploy time, zero downtime

---

## Data Contracts Between Agents

### Agent 1 → Agent 2 (Wasm FFI)
```typescript
// Wasm module exports
init_engine(width: u32, height: u32) → u32  // Cell count
record_click(x: u32, y: u32) → void
record_move(x: u32, y: u32) → void
get_grid_data() → Uint8Array  // Compressed binary
```

### Agent 2 → Agent 4 (HTTP POST)
```typescript
POST /api/heatmap/collect
Body: Uint8Array (binary from get_grid_data)
Query: storeId, sessionId, timestamp, viewportWidth, viewportHeight
```

### Agent 4 → Agent 3 (HTTP GET)
```typescript
GET /api/heatmap/{storeId} → { gridData: base64, gridWidth, gridHeight, stats }
GET /api/heatmap/{storeId}/stats → HeatmapStats { totalClicks, topRegions, ... }
```

### Agent 3 → Agent 1 (Wasm FFI)
```typescript
generate_docx_report(heatmapImg: Uint8Array, statsJson: string) → Uint8Array
```

---

## Key Technologies by Agent

| Agent | Primary Lang | Key Frameworks | Key Tools |
|-------|---|---|---|
| 1 | Rust | wasm-bindgen, serde, zstd | cargo, wasm-pack |
| 2 | TypeScript | Shopify Analytics API | Jest, wasm |
| 3 | TypeScript | React, Remix, Canvas API | Vite, Jest |
| 4 | TypeScript | Express.js, PostgreSQL | Node.js, Docker |
| 5 | Multiple | Jest, Playwright, k6 | npm, cargo, k6 |
| 6 | YAML/Bash | GitHub Actions, Docker | terraform, docker |

---

## Common Integration Points

### Wasm Module Loading
All agents using Wasm import from Agent 1's output:
```typescript
import init, { init_engine, record_click, ... } from '@packages/engine-wasm/pkg';
```

### Environment Variables
```bash
REACT_APP_BACKEND_URL=https://api.yourdomain.com
SHOPIFY_API_KEY=...
SHOPIFY_API_SECRET=...
DATABASE_URL=postgresql://...
REDIS_URL=redis://...
```

### Database
All agents connect to same PostgreSQL instance:
- Agent 4: Writes heatmap data
- Agent 3: Reads via Agent 4 API
- Agent 5: Truncates tables between tests

---

## Validation Checkpoints

### Before Agent 2 Starts (Agent 1 Complete)
- [ ] `cargo test --release` passes (54 tests)
- [ ] `wasm-pack build` succeeds
- [ ] .wasm file generated (< 1 MB gzipped)
- [ ] TypeScript bindings (.d.ts) correct

### Before Agent 3 Starts (Agent 4 Complete)
- [ ] API endpoints tested (3 routes working)
- [ ] Database migrations apply without errors
- [ ] Sample data fetches correctly
- [ ] API documentation (OpenAPI) complete

### Before Agent 5 Starts (Agents 1-4 Complete)
- [ ] All source code compiles
- [ ] No TypeScript strict errors
- [ ] Basic functionality works (can create session, transmit, fetch)
- [ ] No flaky dependencies

### Before Agent 6 Starts (Agents 1-5 Complete)
- [ ] All tests passing
- [ ] Coverage > 95%
- [ ] Performance benchmarks acceptable
- [ ] Code review completed

---

## Success Criteria (Overall Project)

### Functional
- ✅ Pixel collects 100+ events per session
- ✅ Backend stores and retrieves data
- ✅ Dashboard renders heatmap in < 100ms
- ✅ Report generation creates valid .docx
- ✅ End-to-end flow works (user → pixel → backend → dashboard → report)

### Non-Functional
- ✅ Page load impact < 100ms
- ✅ Pixel memory footprint < 1 MB
- ✅ API latency p95 < 500ms
- ✅ Test coverage > 95%
- ✅ Zero critical security issues

### Quality
- ✅ 100% of tests passing
- ✅ Zero flaky tests
- ✅ All code reviewed
- ✅ Documentation complete
- ✅ Deployment runbook tested

---

## Troubleshooting & Escalation

### Common Issues & Resolution

| Issue | Agent | Resolution |
|-------|-------|-----------|
| Wasm compilation fails | 1 | Update Rust, clean cache, rebuild |
| Pixel not loading | 2 | Check Wasm module path, MIME type, network |
| Canvas not rendering | 3 | Verify gridData format, check browser console |
| API 500 error | 4 | Check database connectivity, decompression logic |
| Test timeouts | 5 | Increase timeout, check system resources |
| Deploy fails | 6 | Check credentials, database migrations, env vars |

### Escalation Path
1. **Debug locally** (use logs, DevTools, debugger)
2. **Check specification** (review context doc for agent)
3. **Verify contracts** (data format between agents)
4. **Search existing tests** (patterns for similar scenarios)
5. **Post to team Slack** (with error logs + minimal reproduction)

---

## Document Usage

### For Individual Agents
1. Read your agent's context document
2. Review the "Implementation Guide" section
3. Look at code examples + error handling patterns
4. Reference the "Checklist" before marking task complete

### For Integration
1. Check "Data Contracts Between Agents"
2. Verify HTTP endpoints match specification
3. Test with sample data from upstream agent
4. Verify error handling cascades properly

### For Debugging
1. Find agent in context doc
2. Look up specific error in "Common Pitfalls"
3. Check "Testing Strategy" for test patterns
4. Reference "Error Handling" section for recovery

### For Deployment
1. Read Agent 6 context (DEPLOYMENT.md section)
2. Follow the checklist
3. Use the runbook for common scenarios
4. Monitor metrics for first 24 hours

---

## Next Steps

1. **Distribute Documents**
   - Agent 1: AGENT_1_CONTEXT.md + Multi_Agent_Workflow_Prompts.docx (Task 1.1–1.4)
   - Agent 2: AGENT_2_CONTEXT.md + Multi_Agent_Workflow_Prompts.docx (Task 2.1–2.4)
   - Agents 3–6: AGENTS_3_4_5_6_CONTEXT.md + Multi_Agent_Workflow_Prompts.docx

2. **Setup Development**
   - Agents read their context doc (30 minutes)
   - Agents set up local environment (30 minutes)
   - Agents run existing tests/builds (10 minutes)

3. **Begin Implementation**
   - Agent 1: Start with Task 1.1 (init_engine)
   - Agents 2–6: Wait for upstream dependencies (Agent 1, then 2+4, then 3, then 5, then 6)

4. **Daily Standups**
   - 15 minutes: blockers, progress, questions
   - Reference context docs for self-help
   - Escalate only if stuck > 30 minutes

5. **Handoff Verification**
   - Each agent verifies their checklist before marking "done"
   - Downstream agents validate contracts work
   - Agent 5 runs integration tests
   - Agent 6 documents final status

---

**Total Estimated Duration:** 5 weeks (7 days/week parallel where possible)  
**Total Specification:** 114 KB context + 28 KB prompts  
**Total Test Coverage Target:** 97% (unit), 90% (integration), 70% (E2E)  
**Total Cost Estimate:** $950/month infrastructure

---

**Good luck! 🚀**
