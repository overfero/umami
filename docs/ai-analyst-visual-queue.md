# Analyst background visual checks (Tickets 01–02)

`analyst_verify_render` queues the saved board revision and finishes the chat turn without preparing queries or rendering in that turn. Use the originating chat to see **queued**, **rendering**, **screenshot-ready**, **inspecting**, **inspected**, **inspection-failed**, **stale**, or **failed**. Render completion alone is never verification. The poll returns only job IDs and statuses, with `Cache-Control: private, no-store`; there is no screenshot URL. The inspection worker records a revision-scoped result in normal chat history whether or not a tab is open. It does not reopen the chat turn, write a Pi session, mutate the board, or certify its underlying data.

## Configuration and rollback

- Apply Prisma migrations `30_add_analyst_render_job` and `31_add_analyst_inspection_stage` (`pnpm db:migrate`) before using this build with the queue enabled. Use the same primary PostgreSQL database/schema for the chat API and workers. The queue does not use read replicas.
- Enable `AI_ANALYST_ENABLED=true`, `AI_ANALYST_RENDER_QUEUE_ENABLED=true`, `AI_ANALYST_VERIFIER_ENABLED=true`, and `AI_ANALYST_VERIFIER_LAUNCHER=docker`. Use `AI_ANALYST_VERIFIER_IMAGE=sha256:…` to pin the restricted image built from this checkout. Set `AI_ANALYST_RENDER_WORKER_ENABLED=true` on **one** long-lived production-mode Next Node server, and bind the worker's local app to the same `PORT` used by the existing built canvas. For a source build, `PORT=<port> pnpm exec next start --port <port>` starts the server and the worker. The worker is colocated so its private canvas transport never crosses app processes. Do not use a dev server, serverless instance, or host-browser fallback for acceptance. The trusted worker needs Docker CLI access; the render container receives no Docker socket, host mounts, network, or provider credentials.
- Ticket 01 uses fixed serialized admission before query preparation (one active job per database schema). A 120-second database lease fences late owners and allows one recovery attempt after a crash; a normal renderer failure is terminal. The worker waits for restricted launcher cleanup before releasing a normal claim. A container has its own 45-second wall-clock limit as a backstop for orphaned attach sessions. This does not guarantee cleanup when the Docker daemon itself is unresponsive; investigate the worker host in that case. Ticket 03 will cover configurable multi-worker slots.
- There are at most 64 retained jobs per schema and 8 per principal (including terminal status rows). Work has 15 minutes to finish; accepted PNGs (up to six, 1 MiB each, 6 MiB total) expire 15 minutes after render. A worker or new enqueue sweeps expired data; remaining status rows expire after one hour. The owner-facing readiness path rechecks current task/chat ownership, board/analysis revisions, and source access. Removing a chat cascades to its jobs. Private image data lives in PostgreSQL; treat database access, replicas, WAL and backups accordingly. Application expiry is not a physical erasure claim.
- Set `AI_ANALYST_INSPECTION_WORKER_ENABLED=true` on a long-lived built Node server to enable automatic inspection. It may be colocated with the renderer but does not need Docker. Leave the flag unset for screenshot-only behavior. Inspection has its own PostgreSQL admission lock and one active lease per database/schema, independent of render admission. The render slot is released only after restricted renderer cleanup, before an inspector can claim the screenshot.
- Outside the controlled fixture, inspection additionally requires `AI_ENABLED=true`, the existing server-owned HTTPS gateway configuration (`AI_PROVIDER`, `AI_MODEL`, `AI_BASE_URL`, `AI_EGRESS_ORIGINS`, `AI_PROVIDER_KEY`, `AI_REASONING_LEVEL`), and a current `AI_IMAGE_PREFLIGHT_PATH` / `AI_IMAGE_PREFLIGHT_SHA256` operator attestation bound to the exact build, packaged policy and settings. No fallback provider or caller-chosen configuration. Provision only after checking the exact background multimodal contract with approved evidence; the synthetic run below is not a qualifying preflight. Configure host-level egress enforcement; matching an HTTPS origin and rejecting redirects is not a network sandbox.
- Inspection revalidates the private PNGs and full restricted receipt, including both viewports, all panels, every widget, execution and definition bindings, and a complete set of matching observations. The result can report issues; `inspected` does not mean passed. The worker rechecks principal, chat/task, revisions and source access before disclosure and in the primary settlement transaction. Polling rechecks current validity; the historical chat message describes only the captured revision. Successful settlement immediately discards pixels, keeps only the restricted bindings and issue categories for the job's one-hour retention, and appends one bounded host-generated result to the originating chat. Provider prose is not persisted. A failed provider check can record a result without declaring verification; stale or revoked work does not publish a result.
- The inspection lease is 60 seconds. A crash before dispatch can recover once, with at most three claims total (including notification-only recovery). Each job can reserve only one outbound dispatch, using all validated PNGs in one request (6 MiB raw maximum), with a 25-second provider deadline and 128 KiB response cap. A failure after reservation, including a timeout or crash, is ambiguous: the provider may already have processed or billed the request. Recovery does not resend. Crashes through the final claim or expiry can leave only terminal status rather than a chat message. These are local dispatch/persistence guarantees, not exactly-once external provider execution or billing.
- To roll back inspection only, disable `AI_ANALYST_INSPECTION_WORKER_ENABLED` and restart; existing chat history remains. To roll back the queue, also disable `AI_ANALYST_RENDER_QUEUE_ENABLED` and `AI_ANALYST_RENDER_WORKER_ENABLED` and restart affected instances. Legacy inline behavior then applies under its existing flags. Leave the additive migration in place. Stop workers before using `TRUNCATE analyst_render_job` in the intended schema if queued work and images must be purged; do not truncate chat/task tables. Application deletion does not erase copies from database WAL or backups.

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
  ANALYST_FIXTURE_VISUAL_INSPECTION=1 node scripts/ai/analyst-fixture/app.mjs
```

The final command owns a fresh nonce-named database schema and sanitized project, migrates and seeds it, builds once, and starts without workers. The browser submits through chat, sees the originating stream finish while the check is queued, checks chat-scope denials, closes the tab, and restarts against the same schema with both workers. With the tab still closed, the restricted renderer supplies real screenshot bytes to a controlled, deterministic vision fixture. The test checks one persisted assistant result in the original chat, none in an unrelated chat, and foreign denial. It reopens the chat without a new turn, then changes the board revision and checks the stale status. After stopping the app, the launcher runs `queue.integration.test.ts` in the owned fixture schema, covering independent render/inspection admission, losing a lease after dispatch, no duplicate notifications, and authority revocation before disclosure and during vision. To separately rerun Ticket 01's screenshot-only browser path, repeat the command with `ANALYST_FIXTURE_VISUAL_INSPECTION=0`. Cleanup drops only the owned schema. Stop the fixture container you created once done (`docker stop ticket01-postgres`).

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
