# Contributing to Wasm Heatmap Tracker

Estimated setup time: **< 30 minutes** on a clean machine.

---

## Table of Contents

1. [Repository layout](#repository-layout)
2. [Prerequisites](#prerequisites)
3. [Local setup](#local-setup)
4. [Environment variables](#environment-variables)
5. [Database setup](#database-setup)
6. [Running the stack](#running-the-stack)
7. [Running tests](#running-tests)
8. [Code style](#code-style)
9. [Git workflow](#git-workflow)
10. [Troubleshooting](#troubleshooting)
11. [FAQ](#faq)

---

## Repository layout

```
.
├── packages/
│   └── engine-wasm/        # Rust/Wasm heatmap engine (zstd compression, grid ops)
├── extensions/
│   └── heatmap-pixel/      # Shopify storefront pixel (TypeScript, jsdom tests)
├── server/                 # Express API server (Node.js, PostgreSQL, Redis)
├── web/                    # React/Remix dashboard frontend
├── e2e/                    # Playwright end-to-end tests
├── perf/                   # k6 + browser performance tests
└── api/                    # OpenAPI spec + Swagger UI mount
```

---

## Prerequisites

Install each tool before running the setup steps. Version requirements are
enforced by the build; older versions will fail with explicit errors.

| Tool | Minimum version | Install |
|---|---|---|
| **Node.js** | 18 LTS | [nodejs.org](https://nodejs.org) or `nvm install 18` |
| **npm** | 9 (bundled with Node 18) | included with Node.js |
| **Rust + Cargo** | 1.70 (2021 edition) | `curl https://sh.rustup.rs -sSf \| sh` |
| **wasm-pack** | 0.12 | `cargo install wasm-pack` |
| **PostgreSQL** | 14 | [postgresql.org/download](https://www.postgresql.org/download/) *(or use SQLite for local dev — see below)* |
| **Redis** | 6 | `brew install redis` / `apt install redis-server` |
| **Shopify CLI** | 3 | `npm install -g @shopify/cli` |

> **Shopify sandbox account**: a free [Partners sandbox store](https://partners.shopify.com)
> is required for E2E tests and local pixel development against a real storefront.
> Unit and integration tests run without it.

> **SQLite alternative**: set `DATABASE_URL=sqlite://./dev.db` in `server/.env` to skip
> the PostgreSQL setup entirely for local development.

### Verify tool versions

```bash
node  --version          # v18.x.x or higher
cargo --version          # cargo 1.70.x or higher
wasm-pack --version      # wasm-pack 0.12.x or higher
psql  --version          # psql 14.x or higher
redis-cli --version      # Redis cli 6.x or higher
shopify version          # @shopify/cli/3.x.x
```

---

## Local setup

All steps run from the repository root unless noted.

### 1. Clone

```bash
git clone <repo-url> heatmap-tracker
cd heatmap-tracker
```

### 2. Install Node.js dependencies

```bash
# Root workspace (installs all workspace packages: server, pixel, web, e2e, perf)
npm install
```

### 3. Build the Wasm engine

The Rust crate compiles to a `.wasm` binary + JS bindings in
`packages/engine-wasm/pkg/`.  This directory is gitignored; it must be built
locally before any pixel tests run.

```bash
# Step 3a — compile Rust → Wasm (release profile: optimised for size, LTO enabled)
cd packages/engine-wasm
cargo build --release
cd ../..

# Step 3b — generate the .wasm binary + JS/TS bindings
npm run build:wasm
```

> `npm run build:wasm` runs `wasm-pack build --target bundler --out-dir pkg`
> inside `packages/engine-wasm`.  The `pkg/` output is consumed by the pixel
> and is mocked in unit tests — the real binary is required for integration and
> E2E runs only.

### 4. Configure environment variables

```bash
cp server/.env.example server/.env
```

Edit `server/.env` with your local values (see
[Environment variables](#environment-variables) below).

### 5. Run the database migration

```bash
cd server
npm run db:migrate        # psql $DATABASE_URL -f src/db/schema.sql
cd ..
```

### 6. Start the development server + pixel local

```bash
npm run dev
```

This starts the Express API server and the pixel local watcher in parallel.
The server binds to `http://localhost:3000`.  Verify it is up:

```bash
curl http://localhost:3000/health
# {"status":"ok","timestamp":1743163200000}
```

Open [http://localhost:3000](http://localhost:3000) in your browser to confirm the stack is running.

---

## Environment variables

`server/.env.example` documents every variable.  Copy it to `server/.env`
and fill in your values.

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | no | `3000` | Port the Express server listens on |
| `DATABASE_URL` | **yes** | — | PostgreSQL connection string |
| `REDIS_URL` | no | `redis://localhost:6379` | Redis connection string (cache degrades gracefully if unavailable) |
| `NODE_ENV` | no | `development` | Set to `production` to suppress error stack traces in responses |

### Example `server/.env`

```dotenv
PORT=3000
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/heatmap_db
REDIS_URL=redis://localhost:6379
NODE_ENV=development
```

> **Never commit `.env`.**  It is listed in `.gitignore`.  Only
> `.env.example` (no secrets) is tracked.

---

## Database setup

### Create the database

```bash
createdb heatmap_db
```

### Run the migration

```bash
cd server
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/heatmap_db \
  npm run db:migrate
```

This runs `src/db/schema.sql`, which creates:

- `stores` — one row per Shopify store, holds the `collect_token` used for
  Bearer auth
- `heatmap_sessions` — one row per pixel transmission (compressed binary blob
  + metadata)

Both tables use `CREATE TABLE IF NOT EXISTS` so re-running the migration is
idempotent.

### Seed a test store (manual)

Unit tests use mocks; integration and E2E tests seed their own store row.
For ad-hoc curl testing, insert a store manually:

```bash
psql $DATABASE_URL -c "
INSERT INTO stores (id, shopify_access_token, collect_token)
VALUES ('dev.myshopify.com', 'shpat_dev', 'my-local-token')
ON CONFLICT (id) DO NOTHING;
"
```

Then use `Authorization: Bearer my-local-token` with
`?storeId=dev.myshopify.com` in your requests.

---

## Running the stack

### Development (watch mode)

```bash
# Terminal 1 — API server (restarts on file changes)
cd server && npm run dev

# Terminal 2 — pixel (if working on extensions/heatmap-pixel)
cd extensions/heatmap-pixel && npm run test:watch

# Terminal 3 — Redis (if not running as a system service)
redis-server
```

### Production build

```bash
cd server && npm run build   # tsc → dist/
cd server && npm start       # node dist/index.js
```

---

## Running tests

### Unit tests (Jest + Cargo)

Runs all Jest suites across every workspace package and the Rust test suite — no external services required.

```bash
npm test
```

This executes:
- `server` — mocks DB + Redis
- `extensions/heatmap-pixel` — jsdom environment, mocks Wasm binary
- `web` — React component tests
- `packages/engine-wasm` — `cargo test` (pure functions, no Wasm target needed)

To run a single package in isolation:

```bash
cd server && npm test
cd extensions/heatmap-pixel && npm test
cd packages/engine-wasm && cargo test
```

### Integration tests

```bash
npm run test:integration
```

Requires a running PostgreSQL instance.  Seeds a temporary store row and tears it down after the suite completes.

### End-to-end tests *(requires staging environment + Shopify sandbox)*

```bash
npm run test:e2e
```

Playwright starts the server automatically via `webServer` in `playwright.config.ts`.
The global setup (`e2e/global-setup.ts`) creates a temporary test store row
(`e2e-test.myshopify.com`) and writes credentials to `.e2e-credentials.json`.
Global teardown removes it.  Both files are gitignored.

Requires `DATABASE_URL` to be set (see [Environment variables](#environment-variables)).

```bash
# Headed mode (watch the browser)
npm run test:e2e:headed

# Debug mode (step through with Playwright inspector)
npm run test:e2e:debug
```

### Coverage *(target: > 95%)*

```bash
npm run coverage
```

Runs all unit tests with coverage collection and enforces the **95% line coverage** threshold.
Reports land in `<package>/coverage/`.  PRs that drop below this threshold will not be merged.

> `src/db/index.ts` and `src/cache.ts` are excluded from server coverage — they are thin
> wrappers around `pg` and `ioredis` tested via integration tests, not unit mocks.

### Performance tests

k6 must be installed separately (`brew install k6` / `apt install k6`).

```bash
npm run perf:k6:collect      # collect endpoint load test
npm run perf:k6:dashboard    # dashboard load test
npm run perf:k6:full         # full scenario (collect + dashboard combined)
```

---

## Code style

### TypeScript

- **Formatter**: Prettier, **2-space indent**.  Run: `npx prettier --write .`
- **Linter**: ESLint with the TypeScript plugin.  Run: `npx eslint .`
- **Tsconfig**: strict mode (`strict: true`) — no implicit `any`.

### Rust

- **Formatter**: `rustfmt` — configure your editor to **auto-format on save**.  Run: `cargo fmt`
- **Linter**: Clippy.  Run: `cargo clippy -- -D warnings`

### Pre-commit hooks

Hooks run formatting, linting, and the fast unit-test suite before every
commit.  Set them up once after cloning:

```bash
# From repo root
npx husky install           # or: npm run prepare (if defined in root package.json)
```

If a hook fails, fix the reported issue — do **not** bypass with
`--no-verify`.  CI runs the same checks and will fail on the same errors.

### What reviewers check

- No `any` casts without an explanatory comment.
- New public functions have a JSDoc / doc-comment describing parameters,
  return value, and any invariants.
- No bare `console.log` in server code; use structured `console.error` /
  `console.warn` with a `[module]` prefix (see existing routes).
- Rust: no `unwrap()` / `expect()` in library code reachable from Wasm
  exports — panic in Wasm silently terminates the session.

---

## Git workflow

### Branch naming

| Type | Pattern | Example |
|---|---|---|
| Feature | `feature/<short-name>` | `feature/scroll-depth-api` |
| Bug fix | `fix/<short-name>` | `fix/cache-invalidation-race` |
| Test | `test/<short-name>` | `test/pixel-compression-edge-cases` |
| Docs | `docs/<short-name>` | `docs/openapi-spec` |
| Chore | `chore/<short-name>` | `chore/upgrade-express-5` |

### Commit messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>: <short imperative description>

[optional body — explain why, not what]
[optional footer — e.g. Closes #42]
```

| Type | When to use |
|---|---|
| `feat` | New user-visible feature |
| `fix` | Bug fix |
| `test` | Adding or fixing tests (no prod code change) |
| `refactor` | Code restructure (no behaviour change) |
| `perf` | Performance improvement |
| `docs` | Documentation only |
| `chore` | Tooling, deps, CI — no prod/test code |
| `build` | Build system changes (Cargo, wasm-pack, tsconfig) |

Examples:

```
feat: add dateFrom/dateTo filtering to /stats endpoint

fix: prevent cache key collision when storeId contains dots

test: add edge cases for mergeRawBuffers with mismatched dimensions

chore: upgrade express-rate-limit to v7.1.5
```

### PR requirements

Before opening a pull request:

- [ ] All tests pass: `npm test`
- [ ] Integration tests pass: `npm run test:integration`
- [ ] No new ESLint errors: `npx eslint .`
- [ ] No new Clippy warnings: `cargo clippy -- -D warnings`
- [ ] Coverage remains above **95%**: `npm run coverage`
- [ ] New code has tests; test coverage on the changed files ≥ 95%
- [ ] At least one code review approval
- [ ] PR description explains *why* the change is needed, not just *what* it does

### Merge policy

PRs are **squash-merged** to `main`.  The squash commit message should be the
PR title in Conventional Commits format.  Individual commit history within the
branch does not need to be clean.

---

## Troubleshooting

### Wasm compilation errors

**Symptom**: `cargo build` or `wasm-pack build` fails with compilation errors.

1. Check your Rust version:
   ```bash
   rustup show          # should show active toolchain ≥ 1.70
   rustup update stable # update if needed
   ```
2. Ensure the Wasm target is installed:
   ```bash
   rustup target add wasm32-unknown-unknown
   ```
3. If `wasm-pack` is missing:
   ```bash
   cargo install wasm-pack
   ```
4. Clean stale artifacts and rebuild:
   ```bash
   cd packages/engine-wasm
   cargo clean
   wasm-pack build --target bundler --out-dir pkg
   ```

---

### `pkg/` directory not found at test time

**Symptom**: pixel unit tests fail with `Cannot find module
'../../../packages/engine-wasm/pkg'`.

The Wasm package is **mocked in unit tests** — the real `pkg/` is only needed
for integration and E2E runs.  If you see this error in unit tests, check that
the `moduleNameMapper` in `extensions/heatmap-pixel/jest.config.js` is
pointing to the correct mock path:

```js
'^../../../packages/engine-wasm/pkg$':
  '<rootDir>/src/__tests__/__mocks__/engine-wasm.ts'
```

---

### Database connection errors

**Symptom**: server fails to start with `ECONNREFUSED` or
`password authentication failed`.

1. Confirm PostgreSQL is running:
   ```bash
   pg_isready -h localhost -p 5432
   ```
2. Confirm the database exists:
   ```bash
   psql -l | grep heatmap_db
   ```
3. Confirm `DATABASE_URL` in `server/.env` matches your local credentials:
   ```
   DATABASE_URL=postgresql://<user>:<password>@localhost:5432/heatmap_db
   ```
4. Re-run the migration if the tables are missing:
   ```bash
   cd server && npm run db:migrate
   ```

---

### Redis connection errors

**Symptom**: `[cache] Redis error: connect ECONNREFUSED 127.0.0.1:6379`
appears in the server log.

Redis is a **soft dependency** — the server logs the error and continues.
All GET requests will be cache misses (MISS) and fall through to PostgreSQL.
This is fine for local development.

To suppress the log noise, start Redis:

```bash
redis-server --daemonize yes
```

---

### E2E tests failing with `DATABASE_URL is not set`

The Playwright global setup requires `DATABASE_URL` to seed the test store.
Always pass it explicitly:

```bash
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/heatmap_db \
  npm run test:e2e
```

Or export it in your shell profile:

```bash
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/heatmap_db
```

---

### Known test flakiness

Document any new flaky tests as a GitHub issue before attempting a fix.  Include the test name, failure message, and reproduction steps.

| Test | File | Symptom | Workaround |
|---|---|---|---|
| E2E: server startup timeout | `playwright.config.ts` | Playwright times out waiting for `http://localhost:3000/health` (30 s limit) if the server is slow to compile | Run `npm run dev` in a separate terminal first; Playwright reuses it (`reuseExistingServer: true` in non-CI mode) |
| E2E: Shopify sandbox rate limits | `e2e/` | Intermittent 429s under concurrent test load | Run with `--retries=2` or space out runs |
| Rust: `cargo test` race on parallel threads | `engine-wasm/src/` | Test output interleaved when run with default parallelism | `cargo test -- --test-threads=1` |
| Integration: stale DB state | `server/src/__tests__/` | Test fails if previous run left data behind | Run `npm run db:reset` before `npm run test:integration` |

---

## FAQ

**Q: Do I need a real Shopify store to develop locally?**

No. Unit tests (Jest + Cargo) and integration tests run entirely locally with
no Shopify dependency. A Partners sandbox is only required to test the pixel
loading on an actual storefront or to exercise Shopify CLI commands.

---

**Q: Why is `packages/engine-wasm/pkg/` gitignored?**

The `pkg/` directory is the output of `wasm-pack build` — generated artefacts
(`.wasm`, `.js`, `.d.ts`).  Committing generated files causes merge conflicts
and bloats history.  Every developer and CI pipeline builds it from source.

---

**Q: The server returns `401 Invalid store credentials` for all requests.**

The Bearer token must match the `collect_token` column in the `stores` table
for the given `storeId`.  If you seeded the store manually, double-check the
token you inserted.  E2E tests generate a fresh random token per run and write
it to `.e2e-credentials.json`.

---

**Q: How do I add a new API endpoint?**

1. Add the route handler to `server/src/routes/heatmap.ts`.
2. Add unit tests in `server/src/__tests__/`.
3. Document the endpoint in `api/openapi.yaml` (see existing entries as
   templates).
4. Validate the spec: `python3 -m openapi_spec_validator api/openapi.yaml`.

---

**Q: `cargo clippy` reports warnings on dependencies, not my code.**

Pass `--` to restrict Clippy to workspace crates:

```bash
cargo clippy --workspace -- -D warnings
```

---

**Q: How do I run only one Jest test file?**

```bash
cd server
npx jest src/__tests__/stats.test.ts
```

Or with a name pattern:

```bash
npx jest --testNamePattern "computeFullStats"
```

---

**Q: Coverage is below threshold and `npm test` fails.**

Jest enforces coverage thresholds when `--coverage` is passed
(`npm run test:coverage`).  Plain `npm test` does not enforce them — use it
for fast iteration.  Run `npm run test:coverage` before opening a PR to verify
you meet the minimum floor before CI catches it.
