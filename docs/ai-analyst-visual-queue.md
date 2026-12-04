# Analyst background visual checks (Tickets 01–04)

`analyst_verify_render` queues the saved board revision and streams progress for up to 60 seconds while waiting for render, within the existing turn deadline. If rendering finishes in time and vision is attested for this build, the tool hands the screenshots to the same Assistant turn once, so the Assistant can assess them using the user's request and chat context. New chat jobs are not sent to the separate inspector. Closing the tab after enqueue does not retract the render job, but no images are replayed when the chat reopens. A render failure does not undo the saved board. `rendered` means screenshot delivery, not a certified inspection verdict. Use the originating chat to see **queued**, **rendering**, **screenshot-ready**, **inspecting**, **inspected**, **inspection-failed**, **stale**, or **failed**. Render completion alone is never verification. The poll returns only job IDs and statuses, with `Cache-Control: private, no-store`; there is no screenshot URL. The inspection worker records a revision-scoped result in normal chat history whether or not a tab is open. It does not reopen the chat turn, write a Pi session, mutate the board, or certify its underlying data.

## Configuration and rollback

Use [native-managed](install-native.md) in a dedicated managed sandbox, or [Bubblewrap](ai-analyst-docker-free.md) on a supported Linux host. Docker and Landlock are not selectable application backends. Both supported modes share the background render and inspection contracts, but native-managed adds no OS filesystem or network isolation.

### Vision and legacy inspection

For new Assistant turns, provision the image receipt and use the normal model gateway. The per-user slot stays held while that turn uses the images; the separate inspector and its 60-second provider deadline below apply to legacy jobs and the controlled regression fixture only.

- Set `AI_ANALYST_INSPECTION_WORKER_ENABLED=true` on a long-lived built Node server to enable automatic inspection. It may be colocated with the renderer but does not need Docker. Inspection claims independently and takes over the same user's slot from the screenshot handoff; distinct users can be inspected concurrently across replicas. Leave the flag unset for screenshot-only behavior. A valid screenshot still holds that user's slot until inspection or work/evidence expiry.
- Outside the controlled fixture, inspection additionally requires `AI_ENABLED=true`, the existing server-owned HTTPS gateway configuration (`AI_PROVIDER`, `AI_MODEL`, `AI_BASE_URL`, `AI_EGRESS_ORIGINS`, `AI_PROVIDER_KEY`, `AI_REASONING_LEVEL`), and a current `AI_IMAGE_PREFLIGHT_PATH` / `AI_IMAGE_PREFLIGHT_SHA256` operator attestation bound to the exact build, packaged policy and settings. No fallback provider or caller-chosen configuration. Provision only after checking the exact background multimodal contract with approved evidence; the synthetic run below is not a qualifying preflight. Configure host-level egress enforcement; matching an HTTPS origin and rejecting redirects is not a network sandbox.
- Inspection revalidates the private PNGs and full restricted receipt, including both viewports, all panels, every widget, execution and definition bindings, and a complete set of matching observations. The result can report issues; `inspected` does not mean passed. The worker rechecks principal, chat/task, revisions and source access before disclosure and in the primary settlement transaction. Polling rechecks current validity; the historical chat message describes only the captured revision. Successful settlement immediately discards pixels, keeps only the restricted bindings and issue categories for the job's one-hour retention, and appends one bounded host-generated result to the originating chat. Provider prose is not persisted. A failed provider check can record a result without declaring verification; stale or revoked work does not publish a result.
- The legacy inspection lease is 95 seconds. Deleting a chat/job stops publication but does not release an in-flight inspection slot: it is held until the local call returns or its bounded lease expires on process loss. A crash before dispatch can recover once, with at most three claims total (including notification-only recovery). Each job can reserve only one outbound dispatch, using all validated PNGs in one request (6 MiB raw maximum), with a 60-second provider deadline and 128 KiB response cap. A failure after reservation, including a timeout or crash, is ambiguous: the provider may already have processed or billed the request. Recovery does not resend. Crashes through the final claim or expiry can leave only terminal status rather than a chat message. These are local dispatch/persistence guarantees, not exactly-once external provider execution or billing.
- To roll back inspection only, disable `AI_ANALYST_INSPECTION_WORKER_ENABLED` and restart affected instances. Existing chat history remains. When disabling the full queue, stop the inspector as well as the render workers.

### Browser capture (no browser on the server)

Set `AI_ANALYST_ENABLED=true`, `AI_ANALYST_VERIFIER_ENABLED=true`, `AI_ANALYST_RENDER_QUEUE_ENABLED=true`, and `AI_ANALYST_RENDER_BACKEND=browser`. Apply migration `36_add_browser_capture` with the other queue migrations before starting. Neither render nor inspection worker is needed for new browser-capture jobs; leave both worker flags off if this is the only backend. You do not need a Chromium bundle, guard, or `setup-native.sh`. Use the same build-bound vision preflight as for other image inputs. The private capture endpoint and capture page must be reachable on the chat's own origin; reverse proxies must allow the private upload (up to about 8 MiB of JSON).

The open chat renders an authorized, read-only canvas in temporary same-origin frames at desktop and narrow widths, then submits bounded PNG panels for one-time delivery to the same Assistant turn. It does not open a new tab. Closing or leaving the chat can interrupt capture; the saved board remains and reopening does not resume image delivery. Browser PNGs are user-supplied visual input, not independent render or data certification. They expire or are cleared on handoff and do not appear in chat history. The existing per-user slot covers capture and Assistant inspection; no browser process teardown is performed on the server.

### Render queue

- All chat and worker replicas in the deployment must share **one primary PostgreSQL database and queue schema**. The queue does not use read replicas; separate schemas are separate queues and do not share limits. Keep normal app/source/runtime configuration unchanged.
- Apply migrations `30_add_analyst_render_job`, `31_add_analyst_inspection_stage`, `32_add_analyst_render_slots`, `33_scope_visual_admission_per_user`, `34_add_assistant_render_delivery`, and `35_add_native_render_cutoff` (`pnpm db:migrate`). Before upgrading, drain outstanding calls and verify old renderers have stopped, including those whose chat/job was deleted. Stop all old app/queue replicas before migrating; never mix versions. Migration 33 removes the old cap table, marks leftover render slots as needing cleanup confirmation, and refuses to apply over a live legacy inspection lease. A successful migration cannot attest to old calls with deleted jobs; verify their teardown independently.
- Enable `AI_ANALYST_ENABLED=true`, `AI_ANALYST_RENDER_QUEUE_ENABLED=true`, and `AI_ANALYST_VERIFIER_ENABLED=true`. Select `AI_ANALYST_VERIFIER_LAUNCHER=bubblewrap` and `AI_ANALYST_VERIFIER_RUNTIME` for the staged Linux runtime. For a dedicated managed sandbox, select `AI_ANALYST_VERIFIER_LAUNCHER=native-managed` with the staged runtime and leave `AI_ANALYST_VERIFIER_CGROUP` unset. Set `AI_ANALYST_RENDER_WORKER_ENABLED=true` on each long-lived production-mode Next Node server that should render. Each server runs one render attempt at a time; multiple worker replicas can serve distinct users concurrently. Size and supervise the worker fleet for the platform's resource headroom. For a source build, start each with `PORT=<local-port> pnpm exec next start --port <local-port>`, matching its private canvas port. The canvas transport never crosses app processes. Do not use a dev server, serverless instance, or automatic fallback. Native-managed clears inherited credentials but does not block filesystem or network access at the OS level. Use the platform-level controls described in the native installation guide.
- PostgreSQL enforces **one active visual check per authenticated user**, across all boards, chats, and replicas. There is no configurable deployment-wide work cap. The oldest eligible job can bypass jobs for an already active user. The slot covers query preparation, rendering, verified cleanup, screenshot handoff, and inspection settlement or expiry. The short admission transaction does not serialize work for unrelated users.
- A 150-second render lease fences late settlement. Expired claims that have not reserved cleanup can be retried once. Native-managed attempts have a separate 60-second deadline from claim; expired attempts report `failed` even if cleanup remains unconfirmed. Other modes budget at most 90 seconds and leave at least 50 seconds of lease headroom; neither deadline proves teardown. Cleanup ownership is persisted before launching a renderer (for native-managed, at claim time). Lease expiry, chat/job deletion, process loss and retention sweeps cannot remove a cleanup-required slot. Ordinary failures with proven cleanup settle normally. An unconfirmed cleanup stops that local launcher/worker before it claims again; healthy replicas can serve unrelated users. Use the exact-attempt recovery procedure below.
- There are at most 64 retained jobs per schema and 8 per principal (including terminal status rows). Jobs have a 15-minute queue deadline; the native attempt deadline is separate. Accepted PNGs (up to six, 1 MiB each, 6 MiB total) expire after 60 seconds for Assistant handoff or 15 minutes for legacy inspection, bounded by the job deadline. A successful Assistant take clears stored PNGs immediately. A worker or new enqueue sweeps expired data; remaining status rows expire after one hour. The owner-facing readiness path rechecks current task/chat ownership, board/analysis revisions, and source access. Private image data lives in PostgreSQL; treat database access, replicas, WAL and backups accordingly. Application expiry is not a physical erasure claim.
- To reduce render concurrency, run fewer render-worker replicas and let in-flight work drain. To disable the feature, turn off the queue and both worker flags on all replicas and restart them. Queue rows are not consumed or exposed with the flag off. Disable `AI_ANALYST_VERIFIER_ENABLED` too if no legacy inline verifier should run; `native-managed` never runs inline. Leave the additive migration installed. Do not purge slots while renderer cleanup is uncertain or an inspection may still be in flight.

### Recover one fenced render attempt

Stop the affected app worker to prevent a paused process from later launching. Independently confirm its restricted runtime is fully gone (tear down the enclosing sandbox if the native worker was killed or browser cleanup could not be confirmed), including any owned scratch. Do not infer this from lease age, job absence, a worker exit alone, or an empty process snapshot. Only after that proof and lease expiry, use the database operator role in the intended **primary queue schema**, not an app endpoint. Identify the exact `job_id`, `user_id`, and `lease_token` on the affected `analyst_render_slot` row. These are operational data; do not copy them into app logs or fixture reports.

```sql
-- psql, with job_id, user_id, and lease_token set to the verified attempt.
BEGIN;
DELETE FROM analyst_render_slot
 WHERE job_id = :'job_id'::uuid AND user_id = :'user_id'::uuid
   AND lease_token = :'lease_token'::uuid AND phase = 'render'
   AND cleanup_required AND lease_until <= clock_timestamp()
RETURNING job_id;
-- Commit only if exactly one intended row was returned; otherwise ROLLBACK.
```

Never clear the table or release a slot by user, expiry, or phase alone. A later sweep may retry still-eligible work within the existing attempt budget; it cannot publish from the old token.

`readScreenshotReady(userId, chatId, jobId, signal)` remains an owner-authorized server-only seam. The Assistant render tool claims its own evidence once, clears the stored PNGs, and emits only metadata via the polling API. The inspector uses a separate lease-fenced read and never exposes receipts or screenshots through the polling API.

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

The launcher creates a fresh owned schema and sanitized checkout, applies the queue migrations, builds once, and initially starts without workers. The browser queues work and closes the chat tab. With `ANALYST_FIXTURE_VISUAL_INSPECTION=1` the launcher restarts with both workers. The test checks one durable result in the originating chat before reopening it, scope denials, no turn replay, and a stale status after the board revision changes.

Run the same command with `ANALYST_FIXTURE_VISUAL_INSPECTION=0` to require **screenshot-ready (not visually verified)** in the browser. With both workers enabled, `screenshot-ready` is a real committed state but may be superseded before the next poll. The app does not pad the transition with a delay; the PostgreSQL test reads the state through the owner status service before explicitly allowing the first inspector claim.

After either browser mode the launcher stops the app and runs `queue.integration.test.ts` in the same owned schema. The suite covers concurrent claims for different users, one user's exclusion through handoff and inspection, prelaunch process loss, stale tokens, and unconfirmed cleanup after expiry/deletion. It also covers deletion during provider dispatch, late-provider fencing, durable results, and revocation or revision changes. The browser fixture uses real Docker with one Next render worker; the multi-process suite is not a multi-container load test. Cleanup drops only the owned schema. Stop the fixture container you created once done (`docker stop ticket01-postgres`).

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
