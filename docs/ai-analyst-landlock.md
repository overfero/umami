# Docker-free verifier on Linux without new namespaces

> Historical runbook. The app no longer selects this backend. For current deployments see [Install Umami without Docker](install-native.md).

This is the strict per-render cgroup lane. The separate [platform-managed opt-in](ai-analyst-landlock-platform.md) is for approved sandboxes where the platform owns aggregate resource limits.

`AI_ANALYST_VERIFIER_LAUNCHER=landlock` is an explicit, fail-closed alternative to [Bubblewrap](ai-analyst-docker-free.md). It needs no Docker, new namespaces, setuid, or privileged worker. It uses the same worker, private stdio canvas, render receipt, image limits, authorization checks and independent inspection/notification stages. The app does not configure host security or choose a fallback.

## What this backend proves (and does not)

- The renderer shares the enclosing PID, mount and network namespaces and UID. **PIDs and some host metadata remain visible.** `/proc` directory traversal/listing is allowed for Chromium FD enumeration. File contents are denied except narrowly allowed non-secret kernel/CPU information; worker cannot signal, ptrace, open pidfds or read another process's environment/memory. The seccomp allowlist excludes namespace operations, `io_uring`, keyrings, and inter-process control interfaces. This is one-way confinement; other processes under the same UID can interfere with the worker. Use an otherwise trusted, dedicated account inside a disposable workspace or isolated service host. If PID invisibility, distinct identities, or hostile same-UID coexistence are required, use the Bubblewrap route instead.
- Landlock ABI 4+ restricts file reads/exec to staged Node, pinned Chromium and dependencies plus a handful of system files and the glibc loader. Only the job's fresh `/dev/shm` directory and `/dev/null` are writable. Landlock and the seccomp filter are installed with no-new-privileges and cleared capabilities; only the private stdio descriptors survive the guard. No socket creation, `connect` or `bind`; unnamed UNIX socketpairs serve internal Chromium IPC. `sendto` accepts only a null destination. No host home, project, ambient environment secrets, provider, network proxy or Docker socket access. Landlock is not a mount namespace and does not hide filesystem names/metadata.
- A trusted guard moves its blocked child into a **fresh** cgroup v2 before enabling the worker. Read-back ceilings: 256 tasks, 1 GiB aggregate memory, zero swap, two CPUs of quota. Scratch is charged to memory; each file is capped at 64 MiB, open FD limit is 1024 per process, and the core-file rlimit is zero (verify that the host crash collector does not retain worker memory; Linux piped core handlers have their own policy). The parent is a subreaper with a 45-second independent timer and app-parent-death handling; it kills the job cgroup including detached descendants. The app checks `populated 0` and removes the group/scratch before confirming cleanup. A killed app may leave an **empty** named cgroup and scratch directory for operator cleanup; do not purge another launcher's names. If the guard and app are both killed concurrently, the surrounding service/scope must kill the entire service cgroup. If cleanup cannot be confirmed, the local launcher stops and the durable user slot stays fenced even after lease expiry. Follow [exact-attempt recovery](ai-analyst-visual-queue.md#recover-one-fenced-render-attempt). This shares the kernel and is not a substitute for a VM or patched kernel.

## 1. No-app host checks and staging

Use an unprivileged Linux x86-64 glibc account, Node 24.14.1, a compiler (`/usr/bin/cc`, libc development files and Linux headers), DejaVu fonts, Playwright Chromium libraries, Landlock ABI ≥4 and seccomp. No libseccomp userspace package is required. `/dev/shm` must be writable tmpfs with room for the renderer. The account needs a **writable, predelegated non-root cgroup v2 subtree** with `cpu memory pids` enabled in `cgroup.subtree_control` and writable per-job `cgroup.procs`/`cgroup.kill`. The launcher must sit in a sibling child under that same delegating root so it can migrate its own worker. Read-only or undelegated cgroups and unbounded per-UID/process-only alternatives are unsupported.

```sh
node scripts/ai/verifier/landlock-preflight.mjs           # ABI + filter smoke only
# If a dedicated delegated subtree already exists, check its layout (still not full proof):
# node scripts/ai/verifier/landlock-preflight.mjs "$UMAMI_LANDLOCK_CGROUP"
npm ci --prefix deploy/analyst-verifier --ignore-scripts --no-audit --no-fund
work=$(mktemp -d /tmp/umami-landlock-runbook.XXXXXX)
export PLAYWRIGHT_BROWSERS_PATH="$work/browsers"
node deploy/analyst-verifier/node_modules/playwright-core/cli.js install chromium --only-shell
node scripts/ai/verifier/stage-bubblewrap.mjs "$work/runtime" "$PLAYWRIGHT_BROWSERS_PATH" landlock
```

Do not move the immutable stage; the narrow font configuration is bound to the staging path. Only stage the pinned verified downloads on this host ABI. No compiler or package install is performed by the app.

If a user systemd manager already offers delegation (e.g. an ordinary Linux login on a disposable VM), this uses an isolated, transient scope, without editing any shared policy:

```sh
sh scripts/ai/verifier/landlock-scope.sh proof "$(command -v node)" \
  scripts/ai/verifier/landlock-proof.mjs "$work/runtime"
```

If the enclosing workspace already provides the dedicated delegated subtree, run directly within a child of it instead:

```sh
node scripts/ai/verifier/landlock-proof.mjs "$work/runtime" "$UMAMI_LANDLOCK_CGROUP"
```

The proof checks canary file, environment, other-process content and signal denials, stdio/FD behavior, failed loopback TCP, scratch confinement, cgroup limits and cancellation/expiry with a detached descendant. It then uses the production launcher and restricted protocol to capture a 12-widget synthetic canvas with both viewports. It does not run Next, access PostgreSQL, or exercise vision. Host primitive success alone is not qualification. A local Linux 6.17 x86-64 user-scope run passed the canaries and returned five PNGs; there was no app, database or provider in that run.

**Codespace:** The operator's Ubuntu kernel 6.8 x64 ABI4 probe using a different guard rendered five PNGs from synthetic data; it did not prove these process/cleanup/resource controls. Run the new proof first. If the workspace lacks a delegated subtree or user systemd manager, report it as unsupported, even if Landlock itself works. Do not relax security policy, remount host cgroups, change privileges or substitute an unbounded mode. **Cloudera:** Not accessed or verified; repeat host and integration qualification separately there before considering deployment.

## 2. Native PostgreSQL built fixture (supervisor only)

Reuse the native PostgreSQL setup and prerequisite commands in [section 3 of the Docker-free runbook](ai-analyst-docker-free.md#3-docker-free-built-app-fixture-supervisor-run). Keep the `initdb`/`pg_ctl` setup and marker/cleanup inside the disposable cluster block, but replace its `ANALYST_FIXTURE_*` app invocation with the following. The renderer's stage and the fixture test browser downloads are distinct; keep `$work/runtime` untouched.

```sh
ANALYST_FIXTURE_BUILT=1 ANALYST_FIXTURE_VISUAL_QUEUE=1 ANALYST_FIXTURE_PORT=3341 \
  ANALYST_FIXTURE_VISUAL_INSPECTION=1 ANALYST_FIXTURE_SCHEMA_ONLY=1 \
  ANALYST_FIXTURE_LANDLOCK_RUNTIME="$work/runtime" \
  ANALYST_FIXTURE_NODE_OPTIONS=--max-old-space-size=4096 \
  sh scripts/ai/verifier/landlock-scope.sh fixture "$(command -v node)" scripts/ai/analyst-fixture/app.mjs
```

For an already delegated container, replace the wrapper with `ANALYST_FIXTURE_LANDLOCK_CGROUP="$UMAMI_LANDLOCK_CGROUP" node scripts/ai/analyst-fixture/app.mjs`. Do not set `ANALYST_FIXTURE_BUBBLEWRAP_RUNTIME` in this lane. No Docker command/image/service is used. Expected evidence: `Ticket 04: real Landlock render` with an exact full-board inspection persisted once in the original chat, then `Ticket 04: same-schema PostgreSQL concurrency and inspection regression suite passed` after the app stops. That suite verifies overlapping claims across users, not concurrent Chromium load. Omit schema-only and add `ANALYST_FIXTURE_OVERLAP_PORT=3342` to require the native two-replica overlap lane with migrations 30–33. Controlled vision is a transport/contract fixture, not live-provider or visual-quality qualification.

## Service settings and rollback

Use the [existing long-lived Node/queue requirements](ai-analyst-docker-free.md#long-lived-server-and-rollback), replacing only launcher-specific settings:

```sh
AI_ANALYST_VERIFIER_LAUNCHER=landlock
AI_ANALYST_VERIFIER_RUNTIME=/absolute/immutable/staged/runtime
AI_ANALYST_VERIFIER_CGROUP=/sys/fs/cgroup/dedicated-delegated-subtree
```

These are trusted server settings, not public variables. The `server` wrapper mode can set the cgroup variable inside a transient scope where supported; for production prefer existing service supervision with the required scoped cleanup. The inspection provider keeps all existing image release and source gates; no synthetic provider grant applies to a deployment. Stop admission, verify worker/scope cleanup, disable the worker flags and restart for rollback. No live changes are authorized by this document.
