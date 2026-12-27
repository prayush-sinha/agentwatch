# AgentWatch

Containerized, event-driven GitHub webhook gateway, Redis/BullMQ processing queue, bounded Claude coding-agent diagnostic harness, and Prometheus/Grafana observability stack.

## Architecture

```mermaid
flowchart LR
    GH["GitHub Webhooks\n(PR / CI Failure)"] -->|"Raw HMAC-SHA256\n+ Delivery ID"| GW["Gateway API\n(Express + TypeScript)"]
    GW -->|"202 Accepted + traceId"| GH
    GW --> DEDUP["Redis Dedup\n(SET NX EX 86400)"]
    GW --> Q[("BullMQ Queue\n+ DLQ")]
    Q --> W["Agent Worker\n(Bounded Claude Harness)"]
    W <-->|"Read-Only Diff/Logs\n(mock / live)"| GHAPI["GitHub REST API"]
    W <-->|"Bounded Tool Loop\n+ Zod Contract"| CLAUDE["Claude API\n(@anthropic-ai/sdk)"]
    GW --> PROM["Prometheus\n(/metrics :3000)"]
    W --> PROM2["Prometheus\n(/metrics :9091)"]
    PROM --> GRAF["Grafana\n(Port 3001)"]
    PROM2 --> GRAF
```

## Core Design Invariants

1. **Raw-byte HMAC-SHA256 verification:** `/webhooks/github` uses route-scoped `express.raw` + buffer length check + `crypto.timingSafeEqual` before JSON parsing.
2. **Atomic 24h delivery deduplication:** `SET dedup:<deliveryId> 1 NX EX 86400` prevents duplicate enqueueing, with compensating `DEL` on enqueue failure so `503` retries are not lost.
3. **Non-blocking ingestion:** Gateway performs zero GitHub or Claude I/O on the HTTP path and returns `202 Accepted` with `traceId`.
4. **Bounded coding-agent harness:** Enforces `AGENT_MAX_STEPS=5`, `AGENT_TIMEOUT_MS=30000` via `AbortController`, and `AGENT_MAX_OUTPUT_TOKENS=1500` with read-only path-guarded tools (`get_file_snippet`, `get_failing_log_lines`, `list_changed_files`).
5. **Schema-guaranteed diagnostics:** Every run emits a `DiagnosticReportSchema`-validated report or deterministic fallback (`success | fallback | timeout`).
6. **Low-cardinality metrics:** Prometheus labels use fixed enums only (`event_type`, `status`, `outcome`, `reason`, `state`)—never `trace_id`, `repo`, or `delivery_id`.
7. **Graceful shutdown:** `SIGTERM`/`SIGINT` drains HTTP servers, BullMQ workers, and Redis connections cleanly.

## API & Security Contracts

| Endpoint | Method | Auth | Behavior |
| :--- | :---: | :--- | :--- |
| `/webhooks/github` | `POST` | `X-Hub-Signature-256` (HMAC-SHA256) | Verifies raw body (`401`), ignores `ping`/non-actionable events (`200`), checks Redis/dedup (`503`/`200`), enqueues job (`202`) |
| `/admin/jobs` | `GET` | Bearer JWT (`role: "admin"`) | Lists jobs (`waiting`, `active`, `completed`, `failed`, `delayed`) and queue counts |
| `/admin/jobs/:id/replay` | `POST` | Bearer JWT (`role: "admin"`) | Re-enqueues a `"failed"` DLQ job preserving original `traceId` (`202`); rejects active/non-failed jobs (`409`) |
| `/health` | `GET` | Public | Process liveness (`200`) |
| `/ready` | `GET` | Public | Redis readiness check (`200` / `503`) |
| `/metrics` | `GET` | Internal | Prometheus text metrics (API on `:3000`, Worker on `:9091`) |

## Quickstart

### Local Development (Node.js 22+)

1. Copy `.env.example` to `.env` and install dependencies:
   ```bash
   cp .env.example .env
   npm install
   ```
2. Run quality gates and local tests (uses deterministic `REDIS_MODE=memory`, `GITHUB_MODE=mock`, `ANTHROPIC_MODE=mock` when Redis is not targeted):
   ```bash
   npm run lint
   npm run typecheck
   npm run build
   npm run test:unit
   npm run test:integration
   ```
3. Start services locally (with Redis available at `REDIS_URL`):
   ```bash
   npm run dev:api
   npm run dev:worker
   ```

### Full Docker Compose Stack

Starts `redis`, `api` (`:3000`), `worker` (`:9091`), `prometheus` (`:9090`), and auto-provisioned `grafana` (`:3001`, default login `admin`/`admin`):

```bash
docker compose up --build
```

For production deployments, override `GITHUB_WEBHOOK_SECRET` and `JWT_SECRET` (minimum 16 characters), and optionally enable `GITHUB_MODE=live` (with `GITHUB_TOKEN`) and `ANTHROPIC_MODE=live` (with `ANTHROPIC_API_KEY`).

## Testing & Load Targets

- **Unit & Integration (`Vitest`):**
  - `npm run test:unit` — HMAC verification, env validation, JWT RBAC, tool path-injection/diff-stripping guards, bounded agent loop (step cap, timeout, malformed JSON fallback).
  - `npm run test:integration` — End-to-end webhook ingestion, dedup, retries, DLQ, admin replay, and Redis outage `503` handling (`REDIS_MODE=memory` locally, `REDIS_MODE=redis` in CI/Docker).
- **Load Test (`k6`):**
  ```bash
  k6 run tests/load/webhook-burst.js
  ```
  Target thresholds configured in `tests/load/webhook-burst.js`: `100 req/s` for `30s` with `10%` duplicate delivery IDs, `http_req_failed < 0.01`, and `http_req_duration p(95) < 50ms` (design target `< 25ms`). Execute against a running Docker Compose / Redis stack in a host with `k6` installed to measure live throughput.
- **CI Pipeline (`.github/workflows/ci.yml`):** Runs `lint`, `typecheck`, `build`, `test:unit`, `test:integration` against `redis:7-alpine`, `npm audit --audit-level=high`, and `docker build`.

## Approach Comparison Summary

AgentWatch reconciles the repository's `DESIGN.md` invariants and Case Study blueprint into a single TypeScript ESM codebase with two process entrypoints (`dist/api/server.js` and `dist/worker/main.js`):

- **Standardized tools & metrics:** Aligns Claude tool names (`get_file_snippet`, `get_failing_log_lines`, `list_changed_files`) and canonical `agentwatch_*` low-cardinality Prometheus metrics across API, worker, and Grafana.
- **Dual queue backend (`REDIS_MODE=redis|memory`):** Uses real `ioredis` + `bullmq` in production/CI without fragile Lua mocking (`ioredis-mock`), while providing an in-memory TTL/retry/DLQ backend for fast local test execution on hosts without Redis.
- **Fail-closed security:** Enforces raw-body signature verification prior to JSON parsing, strict POSIX path normalization in agent tools, and `503` backpressure on Redis outages.
