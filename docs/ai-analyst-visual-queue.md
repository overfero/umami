# Analyst background render queue (Ticket 01)

Submitting `analyst_verify_render` queues the current saved board revision and returns to chat without preparing queries or rendering in the turn. Reopen that chat from history to see **queued**, **rendering**, **screenshot-ready (not visually verified)**, **stale**, or **failed**. The chat polls a private, non-cacheable endpoint; it returns only job IDs and statuses. There is no screenshot URL, model image delivery, inspection, result notification, or visual certification in this mode. The existing image preflight remains in effect for the legacy inline path and is not a grant to send these pixels to any provider.

## Configuration and rollback

For the opt-in Linux launcher, native PostgreSQL fixture, and host validation without Docker, see the [Bubblewrap runbook](ai-analyst-docker-free.md). The Docker configuration below is optional.

- Apply Prisma migration `30_add_analyst_render_job` before enabling the feature. Use the same primary PostgreSQL database/schema for the chat API and worker. The queue does not use read replicas. Keep normal app/source/runtime configuration unchanged.
- Enable `AI_ANALYST_ENABLED=true`, `AI_ANALYST_RENDER_QUEUE_ENABLED=true`, `AI_ANALYST_VERIFIER_ENABLED=true`, and `AI_ANALYST_VERIFIER_LAUNCHER=docker`. Use `AI_ANALYST_VERIFIER_IMAGE=sha256:…` to pin the restricted image built from this checkout. Set `AI_ANALYST_RENDER_WORKER_ENABLED=true` on **one** long-lived production-mode Next Node server, and bind the worker's local app to the same `PORT` used by the existing built canvas. For a source build, `PORT=<port> pnpm exec next start --port <port>` starts the server and the worker. The worker is colocated so its private canvas transport never crosses app processes. Do not use a dev server, serverless instance, or host-browser fallback for acceptance. The trusted worker needs Docker CLI access; the render container receives no Docker socket, host mounts, network, or provider credentials.
- Ticket 01 uses fixed serialized admission before query preparation (one active job per database schema). A 120-second database lease fences late owners and allows one recovery attempt after a crash; a normal renderer failure is terminal. The worker waits for restricted launcher cleanup before releasing a normal claim. A container has its own 45-second wall-clock limit as a backstop for orphaned attach sessions. This does not guarantee cleanup when the Docker daemon itself is unresponsive; investigate the worker host in that case. Ticket 03 will cover configurable multi-worker slots.
- There are at most 64 retained jobs per schema and 8 per principal (including terminal status rows). Work has 15 minutes to finish; accepted PNGs (up to six, 1 MiB each, 6 MiB total) expire 15 minutes after render. A worker or new enqueue sweeps expired data; remaining status rows expire after one hour. The owner-facing readiness path rechecks current task/chat ownership, board/analysis revisions, and source access. Removing a chat cascades to its jobs. Private image data lives in PostgreSQL; treat database access, replicas, WAL and backups accordingly. Application expiry is not a physical erasure claim.
- To roll back, disable `AI_ANALYST_RENDER_QUEUE_ENABLED` and `AI_ANALYST_RENDER_WORKER_ENABLED` and restart affected instances. This restores legacy inline behavior under its existing flags. Queue rows are not consumed or exposed with the flag off. Once workers stop, explicitly purge the queue if retaining old screenshots is unacceptable (`TRUNCATE analyst_render_job` in the intended schema); do not drop or rewrite the chat/task tables. If leaving rows in place, physical purge waits until the worker sweeps or the operator removes them.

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

The final command owns a fresh nonce-named database schema and sanitized project, migrates and seeds it, builds once, and starts a flags-on server **without** the worker. The browser test submits through chat, checks that the stream finishes while still queued, checks anonymous/foreign/chat-scope denial, closes the tab, restarts on the same schema with the worker, and reopens chat to see screenshot-ready without replaying the turn. It then revises the board and expects stale with pixels cleared. After stopping the app, the launcher runs `queue.integration.test.ts` against the same owned fixture schema to verify exclusive claims, recovery fencing, bounded attempts, and stale analysis/source revocation. It drops only its owned fixture schema in cleanup. Stop the fixture container you created once validation is done (`docker stop ticket01-postgres`); no push or deployment is part of validation.

Suggested regressions in that same disposable checkout (keep `DATABASE_URL` set as above; no live provider variables):

```sh
pnpm exec vitest run src/lib/analyst-verifier src/lib/ai/assistant \
  'src/app/(main)/assistant/AssistantPage.test.tsx' src/openapi/assistant-contract.test.ts
node --test scripts/ai/verifier/*.test.mjs scripts/ai/assistant-tools.test.mjs \
  scripts/ai/analyst-fixture/{app,offline-provider}.test.mjs
pnpm openapi:generate && pnpm openapi:check && pnpm check:api:client
```

Local handoff is implementation/test source only. The disposable Codespace run is required for test evidence; a screenshot-ready result does not establish vision readiness.
