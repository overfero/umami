# Analyst background render queue (Tickets 01 and 03)

Submitting `analyst_verify_render` queues the current saved board revision and returns to chat without preparing queries or rendering in the turn. Reopen that chat from history to see **queued**, **rendering**, **screenshot-ready (not visually verified)**, **stale**, or **failed**. The chat polls a private, non-cacheable endpoint; it returns only job IDs and statuses. There is no screenshot URL, model image delivery, inspection, result notification, or visual certification in this mode. The existing image preflight remains in effect for the legacy inline path and is not a grant to send these pixels to any provider.

## Configuration and rollback

- All chat and render worker replicas in the deployment must share **one primary PostgreSQL database and queue schema**. The queue does not use read replicas; separate schemas are separate queues and do not share limits. Keep normal app/source/runtime configuration unchanged.
- Apply Prisma migrations `30_add_analyst_render_job` and `32_add_analyst_render_slots` before starting Ticket 03 workers. For an upgrade, stop all old render workers and drain or verify cleanup of their restricted containers first. Do not mix Ticket 01 and Ticket 03 workers: old binaries do not participate in slot accounting. The migration preserves any still-live, persisted claims.
- Enable `AI_ANALYST_ENABLED=true`, `AI_ANALYST_RENDER_QUEUE_ENABLED=true`, `AI_ANALYST_VERIFIER_ENABLED=true`, and `AI_ANALYST_VERIFIER_LAUNCHER=docker`. Use `AI_ANALYST_VERIFIER_IMAGE=sha256:…` to pin the restricted image built from this checkout. Set `AI_ANALYST_RENDER_WORKER_ENABLED=true` on each long-lived production-mode Next Node server that should render. Each server runs at most one attempt at a time; use at least two worker replicas to use both default slots. For a source build, start each with `PORT=<local-port> pnpm exec next start --port <local-port>`, matching its private canvas port. The canvas transport never crosses app processes. Do not use a dev server, serverless instance, or host-browser fallback. Workers need Docker CLI access; render containers receive no Docker socket, host mounts, network, or provider credentials.
- PostgreSQL defaults to **two** concurrent renders overall and enforces **one** per user across chats and replicas. The oldest eligible job can bypass jobs for an already active user. The slot covers query preparation, rendering, and restricted cleanup; screenshot-ready jobs do not hold a slot during inspection. Use the operator's database role in the intended schema to change the global limit (`1`–`8`, integer only):

  ```sql
  UPDATE analyst_render_config SET max_active = 3 WHERE id = 1;  -- replace 3 as needed
  ```

  All workers see the update on their next claim without restarting. Invalid writes are rejected, and if the singleton row is missing workers fail closed. Lowering the limit does not cancel active renders; no new render starts until the active count falls below the new limit. The per-user limit is not configurable.
- A 150-second PostgreSQL lease fences late owners and permits at most one recovery attempt. Ordinary renderer failure with confirmed cleanup is terminal. Deleting a chat revokes authority and cascades to its job, but an in-flight slot survives until cleanup or lease expiry. Abrupt worker death or unconfirmed cleanup retains capacity until expiry. The worker budgets at most 90 seconds for the attempt and leaves at least 50 seconds of lease headroom, including the container's independent 45-second lifetime. Lease expiry is not proof that a wedged Docker daemon or suspended host removed a container; stop affected workers and investigate the host before treating them as healthy. Recovery assumes the primary clock does not jump forward past active leases.
- There are at most 64 retained jobs per schema and 8 per principal (including terminal status rows). Work has 15 minutes to finish; accepted PNGs (up to six, 1 MiB each, 6 MiB total) expire 15 minutes after render. A worker or new enqueue sweeps expired data; remaining status rows expire after one hour. The owner-facing readiness path rechecks current task/chat ownership, board/analysis revisions, and source access. Private image data lives in PostgreSQL; treat database access, replicas, WAL and backups accordingly. Application expiry is not a physical erasure claim.
- To reduce concurrency, set `max_active = 1`; let in-flight work drain. To disable the feature, turn off `AI_ANALYST_RENDER_QUEUE_ENABLED` and `AI_ANALYST_RENDER_WORKER_ENABLED` on all replicas and restart them. This restores legacy inline behavior under its existing flags. Queue rows are not consumed or exposed with the flag off. Leave the additive migration installed; do not manually drop the config or lease table as a rollback. If retaining screenshots is unacceptable, verify worker and container shutdown, then purge only the queue and slots in the intended schema (`TRUNCATE analyst_render_job, analyst_render_slot`); never truncate chat or task tables.

`readScreenshotReady(userId, chatId, jobId, signal)` is the server-only handoff for a later inspector. It returns the receipt (execution IDs, definition hashes, revision bindings, viewport/coverage) and matching bounded PNGs only while the original principal is still authorized. Future consumers must check authority again before external disclosure and final result settlement. Nothing invokes a vision provider or records observations here.

## Supervisor validation (disposable Codespace checkout only)

Use the committed source (no live app, database, or provider credentials). Prerequisites: Node 22.23.4 or compatible pinned checkout version, pnpm 12.3.4, working local Docker (including the restricted `--network none` launcher), `psql`, and sufficient RAM for a one-worker webpack build plus Chromium. Bind the synthetic PostgreSQL service to `127.0.0.1:25432` with user/database `ai_synthetic`, fixture-only trust auth, and the marker `public.ai_synthetic_owner` containing exactly `umami-ai-synthetic-r3`. Do not point this at an existing unowned listener. On an empty disposable Docker host, for example:

```sh
docker run --rm -d --name ticket01-postgres -p 127.0.0.1:25432:5432 \
  -e POSTGRES_USER=ai_synthetic -e POSTGRES_DB=ai_synthetic \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16
# Wait for pg_isready (e.g. docker exec ticket01-postgres pg_isready -U ai_synthetic).
psql -h 127.0.0.1 -p 25432 -U ai_synthetic -d ai_synthetic -v ON_ERROR_STOP=1 -c \
  "create table public.ai_synthetic_owner (owner text); insert into public.ai_synthetic_owner values ('umami-ai-synthetic-r3');"

pnpm install --frozen-lockfile
npm ci --prefix scripts/ai/install --install-strategy=nested --ignore-scripts
export AI_PI_ROOT="$(realpath scripts/ai/install/node_modules/@earendil-works/pi-coding-agent)"
export PG_BIN="$(dirname "$(command -v psql)")"
export DATABASE_URL='postgresql://ai_synthetic@127.0.0.1:25432/ai_synthetic?schema=public'
pnpm exec playwright install --with-deps chromium
pnpm exec prisma generate
sh scripts/ai/verifier/build-image.sh
ANALYST_FIXTURE_BUILT=1 ANALYST_FIXTURE_VISUAL_QUEUE=1 ANALYST_FIXTURE_PORT=3341 \
  ANALYST_FIXTURE_NODE_OPTIONS=--max-old-space-size=4096 \
  node scripts/ai/analyst-fixture/app.mjs
```

The final command owns a fresh nonce-named database schema and sanitized project, migrates and seeds it, builds once, and starts a flags-on server **without** the worker. The browser test submits through chat, checks that the stream finishes while still queued, checks anonymous/foreign/chat-scope denial, closes the tab, restarts on the same schema with the worker, and reopens chat to see screenshot-ready without replaying the turn. It then revises the board and expects stale with pixels cleared. After stopping the app, the launcher runs `queue.integration.test.ts` against that same schema. Independent Node worker processes compete for PostgreSQL claims to exercise default two-slot admission, per-user skipping across chats, the shared override and invalid writes, process death, and old-token fencing. A separate test uses real worker query preparation and the restricted launcher with a controlled Docker CLI double to block cleanup while another process tries to claim, including after chat deletion. The built browser smoke uses real Docker but one Next worker; the multi-process suite is not a simultaneous multi-container load test. It drops only its owned fixture schema in cleanup. Stop the fixture container you created once validation is done (`docker stop ticket01-postgres`); no push or deployment is part of validation.

Suggested regressions in that same disposable checkout (keep `DATABASE_URL` set as above; no live provider variables):

```sh
pnpm exec vitest run src/lib/analyst-verifier src/lib/ai/assistant \
  'src/app/(main)/assistant/AssistantPage.test.tsx' src/openapi/assistant-contract.test.ts
node --test scripts/ai/verifier/*.test.mjs scripts/ai/assistant-tools.test.mjs \
  scripts/ai/analyst-fixture/{app,offline-provider}.test.mjs
pnpm openapi:generate && pnpm openapi:check && pnpm check:api:client
```

Local handoff is implementation/test source only. The disposable Codespace run is required for test evidence; a screenshot-ready result does not establish vision readiness.
