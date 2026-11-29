# Analyst background visual checks (Tickets 01–03)

`analyst_verify_render` queues the saved board revision and finishes the chat turn without preparing queries or rendering in that turn. Use the originating chat to see **queued**, **rendering**, **screenshot-ready**, **inspecting**, **inspected**, **inspection-failed**, **stale**, or **failed**. Render completion alone is never verification. The poll returns only job IDs and statuses, with `Cache-Control: private, no-store`; there is no screenshot URL. The inspection worker records a revision-scoped result in normal chat history whether or not a tab is open. It does not reopen the chat turn, write a Pi session, mutate the board, or certify its underlying data.

## Configuration and rollback

Use [Bubblewrap](ai-analyst-docker-free.md), [Landlock + seccomp](ai-analyst-landlock.md), or the optional Docker launcher on a supported host. All use the same render and inspection contracts.

### Inspection

- Set `AI_ANALYST_INSPECTION_WORKER_ENABLED=true` on a long-lived built Node server to enable automatic inspection. It may be colocated with the renderer but does not need Docker. Leave the flag unset for screenshot-only behavior. Inspection has its own PostgreSQL admission lock and one active lease per database/schema, independent of render admission. The render slot is released only after restricted renderer cleanup, before an inspector can claim the screenshot.
- Outside the controlled fixture, inspection additionally requires `AI_ENABLED=true`, the existing server-owned HTTPS gateway configuration (`AI_PROVIDER`, `AI_MODEL`, `AI_BASE_URL`, `AI_EGRESS_ORIGINS`, `AI_PROVIDER_KEY`, `AI_REASONING_LEVEL`), and a current `AI_IMAGE_PREFLIGHT_PATH` / `AI_IMAGE_PREFLIGHT_SHA256` operator attestation bound to the exact build, packaged policy and settings. No fallback provider or caller-chosen configuration. Provision only after checking the exact background multimodal contract with approved evidence; the synthetic run below is not a qualifying preflight. Configure host-level egress enforcement; matching an HTTPS origin and rejecting redirects is not a network sandbox.
- Inspection revalidates the private PNGs and full restricted receipt, including both viewports, all panels, every widget, execution and definition bindings, and a complete set of matching observations. The result can report issues; `inspected` does not mean passed. The worker rechecks principal, chat/task, revisions and source access before disclosure and in the primary settlement transaction. Polling rechecks current validity; the historical chat message describes only the captured revision. Successful settlement immediately discards pixels, keeps only the restricted bindings and issue categories for the job's one-hour retention, and appends one bounded host-generated result to the originating chat. Provider prose is not persisted. A failed provider check can record a result without declaring verification; stale or revoked work does not publish a result.
- The inspection lease is 60 seconds. A crash before dispatch can recover once, with at most three claims total (including notification-only recovery). Each job can reserve only one outbound dispatch, using all validated PNGs in one request (6 MiB raw maximum), with a 25-second provider deadline and 128 KiB response cap. A failure after reservation, including a timeout or crash, is ambiguous: the provider may already have processed or billed the request. Recovery does not resend. Crashes through the final claim or expiry can leave only terminal status rather than a chat message. These are local dispatch/persistence guarantees, not exactly-once external provider execution or billing.
- To roll back inspection only, disable `AI_ANALYST_INSPECTION_WORKER_ENABLED` and restart affected instances. Existing chat history remains. When disabling the full queue, stop the inspector as well as the render workers.

### Render queue

- All chat and worker replicas in the deployment must share **one primary PostgreSQL database and queue schema**. The queue does not use read replicas; separate schemas are separate queues and do not share limits. Keep normal app/source/runtime configuration unchanged.
- Apply migrations `30_add_analyst_render_job`, `31_add_analyst_inspection_stage`, and `32_add_analyst_render_slots` (`pnpm db:migrate`) before starting the merged queue. For an upgrade, stop all old workers and drain or verify cleanup of their restricted containers first. Do not mix workers that predate slot accounting with the merged workers. Migration 32 preserves any still-live, persisted render claims.
- Enable `AI_ANALYST_ENABLED=true`, `AI_ANALYST_RENDER_QUEUE_ENABLED=true`, and `AI_ANALYST_VERIFIER_ENABLED=true`. Select `AI_ANALYST_VERIFIER_LAUNCHER=bubblewrap` and `AI_ANALYST_VERIFIER_RUNTIME` for the staged Linux runtime. For same-namespace confinement use `AI_ANALYST_VERIFIER_LAUNCHER=landlock`, its staged runtime, and `AI_ANALYST_VERIFIER_CGROUP`. For Docker only, select `AI_ANALYST_VERIFIER_LAUNCHER=docker` and pin the restricted image built from this checkout with `AI_ANALYST_VERIFIER_IMAGE=sha256:…`. Set `AI_ANALYST_RENDER_WORKER_ENABLED=true` on each long-lived production-mode Next Node server that should render. Each server runs at most one attempt at a time; use at least two worker replicas to use both default slots. For a source build, start each with `PORT=<local-port> pnpm exec next start --port <local-port>`, matching its private canvas port. The canvas transport never crosses app processes. Do not use a dev server, serverless instance, or host-browser fallback. Only Docker-mode workers need Docker CLI access. The restricted worker receives no host sockets, host secrets, or network access.
- PostgreSQL defaults to **two** concurrent renders overall and enforces **one** per user across chats and replicas. The oldest eligible job can bypass jobs for an already active user. The slot covers query preparation, rendering, and restricted cleanup; screenshot-ready jobs do not hold a slot during inspection. Use the operator's database role in the intended schema to change the global limit (`1`–`8`, integer only):

  ```sql
  UPDATE analyst_render_config SET max_active = 3 WHERE id = 1;  -- replace 3 as needed
  ```

  All workers see the update on their next claim without restarting. Invalid writes are rejected, and if the singleton row is missing workers fail closed. Lowering the limit does not cancel active renders; no new render starts until the active count falls below the new limit. The per-user limit is not configurable.
- A 150-second PostgreSQL lease fences late owners and permits at most one recovery attempt. Ordinary renderer failure with confirmed cleanup is terminal. Deleting a chat revokes authority and cascades to its job, but an in-flight slot survives until cleanup or lease expiry. Abrupt worker death or unconfirmed cleanup retains capacity until expiry. The worker budgets at most 90 seconds for the attempt and leaves at least 50 seconds of lease headroom, including the container's independent 45-second lifetime. Lease expiry is not proof that a wedged Docker daemon or suspended host removed a container; stop affected workers and investigate the host before treating them as healthy. Recovery assumes the primary clock does not jump forward past active leases.
- There are at most 64 retained jobs per schema and 8 per principal (including terminal status rows). Work has 15 minutes to finish; accepted PNGs (up to six, 1 MiB each, 6 MiB total) expire 15 minutes after render. A worker or new enqueue sweeps expired data; remaining status rows expire after one hour. The owner-facing readiness path rechecks current task/chat ownership, board/analysis revisions, and source access. Private image data lives in PostgreSQL; treat database access, replicas, WAL and backups accordingly. Application expiry is not a physical erasure claim.
- To reduce concurrency, set `max_active = 1`; let in-flight work drain. To disable the feature, turn off `AI_ANALYST_RENDER_QUEUE_ENABLED` and `AI_ANALYST_RENDER_WORKER_ENABLED` on all replicas and restart them. This restores legacy inline behavior under its existing flags. Queue rows are not consumed or exposed with the flag off. Leave the additive migration installed; do not manually drop the config or lease table as a rollback. If retaining screenshots is unacceptable, verify worker and container shutdown, then purge only the queue and slots in the intended schema (`TRUNCATE analyst_render_job, analyst_render_slot`); never truncate chat or task tables.

`readScreenshotReady(userId, chatId, jobId, signal)` remains an owner-authorized server-only seam. The inspector uses a separate lease-fenced read and never exposes receipts or screenshots through the polling API.

## Supervisor validation (disposable Codespace checkout only)

This is the optional Docker-backed regression fixture for Tickets 01–03. Use the separate [Docker-free 12-widget runbook](ai-analyst-docker-free.md) for Ticket 04; Docker results are not evidence for Bubblewrap.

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
  ANALYST_FIXTURE_VISUAL_INSPECTION=1 node scripts/ai/analyst-fixture/app.mjs
```

The launcher creates a fresh owned schema and sanitized checkout, applies both stage migrations, builds once, and initially starts without workers. The browser queues work and closes the chat tab. With `ANALYST_FIXTURE_VISUAL_INSPECTION=1` the launcher restarts with both workers. The test checks one durable result in the originating chat before reopening it, scope denials, no turn replay, and a stale status after the board revision changes.

Run the same command with `ANALYST_FIXTURE_VISUAL_INSPECTION=0` to require **screenshot-ready (not visually verified)** in the browser. With both workers enabled, `screenshot-ready` is a real committed state but may be superseded before the next poll. The app does not pad the transition with a delay; the PostgreSQL test reads the state through the owner status service before explicitly allowing the first inspector claim.

After either browser mode the launcher stops the app and runs `queue.integration.test.ts` in the same owned schema. The suite covers the shared slot cap and override, per-user skipping, process loss, stale render-token fencing, and cleanup fencing (including deletion during restricted cleanup). It also covers independent inspection admission, late-provider fencing, durable results, and revocation or revision changes. The browser fixture uses real Docker with one Next render worker; the multi-process suite is not a multi-container load test. Cleanup drops only the owned schema. Stop the fixture container you created once done (`docker stop ticket01-postgres`).

Suggested regressions in that same disposable checkout (keep `DATABASE_URL` set as above; no live provider variables):

```sh
pnpm exec vitest run src/lib/analyst-verifier src/lib/ai/assistant \
  'src/app/(main)/assistant/AssistantPage.test.tsx' src/openapi/assistant-contract.test.ts
node --test scripts/ai/verifier/*.test.mjs scripts/ai/assistant-tools.test.mjs \
  scripts/ai/analyst-fixture/{app,offline-provider}.test.mjs
pnpm exec vitest run src/lib/ai/assistant/analyst/render-queue/inspection-{contract,provider}.test.ts
pnpm exec tsc --noEmit
pnpm openapi:generate && pnpm openapi:check && pnpm check:api:client
```

The fixture proves lifecycle, private render transport, bounded coverage and durable notification on synthetic data. It does not assess screenshot quality, qualify a live provider or authorize deployment. The exact built app/PostgreSQL run belongs to the supervisor in the isolated Codespace.
