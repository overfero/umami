# Docker-free Linux Analyst visual verification (Ticket 04)

This is the Bubblewrap lane. Where new namespaces are unavailable, see the separate [Landlock + seccomp lane](ai-analyst-landlock.md).
`bubblewrap` is an explicit, server-only launcher selection. It runs the existing verifier worker and PNG protocol; it does not enable vision, change authority checks, or turn `screenshot-ready` into inspection. Docker remains a separate, optional selection. Bubblewrap failure has no Docker, plain Chromium, setuid, or privileged fallback.

## 1. Check the host before installing or building anything

Supported configuration: a dedicated unprivileged account on a disposable Linux x86-64 glibc desktop/VM or server (e.g. Ubuntu 24.04), with a working user systemd session (systemd 254+, unified cgroup v2, effective `cpu`, `memory`, and `pids` controllers), the distribution's non-setuid `/usr/bin/bwrap` (0.9+ with the required options), and `/usr/bin/setpriv`. The host must **already** permit the required user, PID, network, IPC, UTS and cgroup namespaces under its security policy and permit seccomp filters. A usable `/run/user/$UID/bus` is required for full validation. Run as the exact worker account, not root, `sudo`, or an account with a privileged launcher.

```sh
node scripts/ai/verifier/bubblewrap-preflight.mjs
```

This only exercises namespaces on a harmless system binary. It does not start systemd scopes, use a staged runtime, install a browser, start Next, access PostgreSQL, or call a provider. Exit nonzero means **unsupported**. The existing Codespace has Bubblewrap **0.11.1**, but its unprivileged namespace smoke returned `No permissions to create a new namespace`; it cannot validate this launcher in its current configuration. Keep the Codespace policy unchanged. Use a separate supported host/session instead. Do not change sysctls, AppArmor, container privileges, or shared host security policies to pass.

## 2. Stage and validate the worker (no DB, migrations, app build or provider)

Use Node 24.14.1 (or a compatible supported Node with `process.execve`), glibc x86-64, Playwright's Chromium system libraries and DejaVu fonts. Have the host administrator install the normal OS packages outside the application, following the pinned Playwright CLI's `install-deps --dry-run chromium` list. Do not let the app install or elevate anything. In a clean checkout, as the worker account:

```sh
npm ci --prefix deploy/analyst-verifier --ignore-scripts --no-audit --no-fund
# These are private operator-owned paths. Keep the runtime outside the checkout and app state.
work=$(mktemp -d /tmp/umami-verifier-runbook.XXXXXX)
export PLAYWRIGHT_BROWSERS_PATH="$work/browsers"
node deploy/analyst-verifier/node_modules/playwright-core/cli.js install chromium --only-shell
node scripts/ai/verifier/stage-bubblewrap.mjs "$work/runtime" "$PLAYWRIGHT_BROWSERS_PATH"
node scripts/ai/verifier/bubblewrap-proof.mjs "$work/runtime"
```

The stage copies the selected Node executable, pinned Playwright driver and headless shell, their ELF dependencies, four fonts, generated minimal config and the existing worker modules. Stage only trusted dependencies with `npm ci`; never stage a live checkout, downloaded untrusted executable, system root, home or shared browser cache as the runtime. The launcher rejects noncanonical/symlink paths, linked or special entries, and group/world-writable or setid stage contents. The directory and all ancestors must be operator-controlled and kept immutable while in use. The stage is host-ABI-specific: restage from trusted inputs after Node, Chromium, worker source, or OS library updates. `READY` identifies the staging format, not a cryptographic release signature.

Each render runs in a random transient **user** scope. Before the worker can start, the guard verifies actual cgroup v2 limits (not just requested systemd properties): **256 tasks, 1 GiB RAM, zero swap, two CPUs' worth of quota**. The scope expires independently after **45 s**; a lost app/pipe must not leave a reusable worker. The dispatcher deadline stays **30 s**. The sandbox maps UID/GID 10001, drops capabilities, locks further user namespaces, uses no-new-privileges and limits socket families with seccomp. It has a separate network namespace, a read-only staged mount, PID-local `/proc`, synthetic `/dev`, and private **128 MiB each** `/tmp` and `/dev/shm`. No access to host home, checkout, DB, provider env, host sockets or arbitrary HTTP; the only app channel is the existing bounded, authorized JSON-lines protocol. Chromium's own sandbox is not the security boundary here; the outer host sandbox is mandatory. This shares the Linux kernel and is not a VM or protection against kernel vulnerabilities; use patched software and separate worker infrastructure from unrelated workloads.

On cancellation the launcher fences its runner PID, stops the scope as a group and checks for inactivity/absence before returning. If the user manager cannot confirm it, `worker_cleanup_failed` fences the local launcher and retains the affected user's slot until [exact-attempt recovery](ai-analyst-visual-queue.md#recover-one-fenced-render-attempt). The runtime cap is a backstop, not a guarantee under a broken kernel or user manager. Stop the worker and investigate its `umami-verifier-*.scope` units if cleanup repeatedly fails; do not reuse a possibly hung host. The proof uses its own loopback listener and synthetic canaries, confirms cgroup configuration, tests cancellation and independent expiry with a detached descendant, then renders a 12-widget **synthetic table canvas** and validates both viewport receipts and PNGs. No outside server is required; this is not Next board or vision evidence.

## 3. Docker-free built app fixture (supervisor run)

After both host checks pass, use an empty disposable PostgreSQL instance and the sanitized fixture app. The fixture intentionally accepts **only** the canonical loopback synthetic database, no managed URL or credentials. Native PostgreSQL is the Docker-free fixture path; for a real deployment the app can use its usual native or managed primary PostgreSQL configuration. The example below uses PostgreSQL 16 binaries already installed by the operator and refuses to start if the fixture TCP port is in use. Never seed a shared or live database. Use an environment with no live app or provider configuration.

```sh
# Use a clean shell with normal local dependency tooling. No live provider variables.
export PG_BIN=/usr/lib/postgresql/16/bin
export DATABASE_URL='postgresql://ai_synthetic@127.0.0.1:25432/ai_synthetic?schema=public'
# Prepopulate the frozen workspace store so the fixture can install offline into its clean root.
pnpm install --frozen-lockfile
npm ci --prefix scripts/ai/install --install-strategy=nested --ignore-scripts
export AI_PI_ROOT="$(realpath scripts/ai/install/node_modules/@earendil-works/pi-coding-agent)"
# The independent fixture browser also needs the pinned workspace Chromium (not the worker stage).
pnpm exec playwright install chromium
pnpm exec prisma generate
node --test scripts/ai/verifier/bubblewrap.test.mjs \
  scripts/ai/verifier/offline-vision.test.mjs scripts/ai/analyst-fixture/offline-provider.test.mjs
node --test --test-name-pattern='Bubblewrap fixture' scripts/ai/analyst-fixture/app.test.mjs

# This block owns only its new PGDATA; it stops that cluster, never an existing listener.
(
  set -eu
  if ss -H -ltn '( sport = :25432 )' | grep -q .; then
    echo 'Fixture port 25432 already has a listener; refusing' >&2
    exit 1
  fi
  pgdata=$(mktemp -d /tmp/umami-verifier-pg.XXXXXX)
  cleanup() {
    if [ -f "$pgdata/postmaster.pid" ]; then
      "$PG_BIN/pg_ctl" -D "$pgdata" -m fast -w stop || return 1
    fi
    rm -rf -- "$pgdata"
  }
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  "$PG_BIN/initdb" -D "$pgdata" -U ai_synthetic --auth=trust
  "$PG_BIN/pg_ctl" -D "$pgdata" -l "$pgdata/server.log" -w \
    -o "-h 127.0.0.1 -p 25432 -k $pgdata" start
  "$PG_BIN/createdb" -h 127.0.0.1 -p 25432 -U ai_synthetic ai_synthetic
  "$PG_BIN/psql" -X -h 127.0.0.1 -p 25432 -U ai_synthetic -d ai_synthetic \
    -v ON_ERROR_STOP=1 -c "create table public.ai_synthetic_owner (owner text);
    insert into public.ai_synthetic_owner values ('umami-ai-synthetic-r3');"
  ANALYST_FIXTURE_BUILT=1 ANALYST_FIXTURE_VISUAL_QUEUE=1 ANALYST_FIXTURE_PORT=3341 \
    ANALYST_FIXTURE_VISUAL_INSPECTION=1 ANALYST_FIXTURE_BUBBLEWRAP_RUNTIME="$work/runtime" ANALYST_FIXTURE_SCHEMA_ONLY=1 \
    ANALYST_FIXTURE_NODE_OPTIONS=--max-old-space-size=4096 \
    node scripts/ai/analyst-fixture/app.mjs
)
# After no jobs remain, remove only this invocation's own stage/cache if no longer needed.
rm -rf -- "$work"
```

`ANALYST_FIXTURE_SCHEMA_ONLY=1` uses `prisma db push` **only** on the newly created, marker-owned nonce schema, and seeds the synthetic admin. It does not qualify production migrations or other SQL-only constraints/indexes. Omit the flag for the normal migration-based fixture pass on another empty disposable database. Keep trust authentication on loopback on the disposable host only.

The Docker-free lane requires inspection and never probes the Docker CLI. It submits a normal saved 12-widget board from chat with the workers off, closes the tab, and restarts with both independent workers. The fixture-controlled provider requires fresh fixture/DB/build gates, every PNG hash, both viewport starts and exactly `w1`–`w12` on every panel; it makes no network call. The browser driver waits for settlement with the tab closed, verifies exactly one persisted result in the originating chat and none in the unrelated chat, denies foreign/anonymous reads, reopens without replay, verifies complete settled observations and cleared raw pixels, then checks revision invalidation.

The launcher stops the app and runs `src/lib/ai/assistant/analyst/render-queue/queue.integration.test.ts` in the **same owned PostgreSQL schema before cleanup**. It checks overlapping multi-process claims for different users, same-user exclusion through inspection, and cleanup/deletion and revocation fences. The command above uses one real Bubblewrap render worker, not a multi-browser load test. For a two-replica native proof, omit schema-only and set `ANALYST_FIXTURE_OVERLAP_PORT=3342` as in the [platform-managed runbook](ai-analyst-landlock-platform.md#supervisor-native-postgresql-integrated-fixture), keeping the Bubblewrap runtime selection. The concurrency suite's fake Docker CLI in one cleanup regression does not require Docker. On success expect both `Ticket 04: real Bubblewrap render` and `Ticket 04: same-schema PostgreSQL concurrency and inspection regression suite passed`.

A preflight or a synthetic canvas pass is not integrated acceptance; the entire supported-host run is required. The controlled provider exercises the inspection contract and persistence, not screenshot quality or live-provider qualification. Do not bypass image or source gates.

## Long-lived server and rollback

Use the [queue deployment requirements](ai-analyst-visual-queue.md) and the current production migrations, source pointer and asset build. For a qualified source deployment start the worker colocated with the built Next Node app (the private canvas is process-local), not in Next dev, Edge, or a separate process. Set:

```sh
AI_ANALYST_ENABLED=true
AI_ANALYST_VERIFIER_ENABLED=true
AI_ANALYST_VERIFIER_LAUNCHER=bubblewrap
AI_ANALYST_VERIFIER_RUNTIME=/absolute/operator-owned/staged-runtime
AI_ANALYST_RENDER_QUEUE_ENABLED=true
AI_ANALYST_RENDER_WORKER_ENABLED=true
# Optional; requires the operator-attested image preflight and configured gateway:
AI_ANALYST_INSPECTION_WORKER_ENABLED=true
```

These are server runtime settings, not `NEXT_PUBLIC_*` values. The stage is external even for standalone deployment; do not broaden Next output tracing or ship worker dependencies in application routes. Standalone must carry its corresponding `.next/static` and public assets as usual; the source build recipe above uses `next start`. Stop admission/disable the worker flags and restart to roll back; do not change to an unisolated launcher. Switching intentionally to the optional Docker deployment is an operator action, never a fallback. See the queue runbook for retention and safe rollback. Nothing here authorizes a live deploy or live provider call.
