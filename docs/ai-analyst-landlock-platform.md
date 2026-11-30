# Platform-managed Landlock verifier (Ticket 04)

> Historical runbook. The app no longer selects this backend. For current deployments see [Install Umami without Docker](install-native.md).

Use `AI_ANALYST_VERIFIER_LAUNCHER=landlock-platform` only in an operator-approved, disposable or dedicated Linux sandbox whose platform owns aggregate CPU, memory, PID, and scratch limits and can stop the whole sandbox. It is explicit, not fallback from strict `landlock` or Bubblewrap. No cgroup delegation, cgroup writes, systemd, Docker, or new namespaces are required. This mode does **not** attest to any per-render aggregate quotas. The [strict Landlock mode](ai-analyst-landlock.md) still requires per-render cgroups.

The worker still runs as a non-root account, under the same Landlock filesystem rules and seccomp egress restrictions, with a clean environment, private stdio, and validated bounded PNG receipts. The bounded PostgreSQL backlog, independent inspection worker, and 30-second dispatcher deadline still apply. Admission is one active check per user across replicas, including handoff and inspection. The guard has its own 45-second wall timer. File size (64 MiB per file), FD count (1,024 per process) and core-file rlimits remain in place, but are not substitute aggregate CPU/RAM/PID limits. The worker can see PIDs and some filesystem/kernel metadata; this does not isolate hostile same-UID workloads or protect against exhaustion of the enclosing sandbox. Start with one render-worker replica until platform headroom is understood. Verify host crash collection does not retain worker bytes.

On normal exit, cancellation, expiry, or app-parent death, the trusted subreaper signals only its owned children with pidfds, including descendants adopted after their parents exit. It returns a trusted success/failure category only after `waitpid` reports no children; an empty `/proc` snapshot is not proof. A bounded cleanup failure or guard loss fences the launcher and stops local render claims. The durable user slot is reserved at claim time; it survives app death, job deletion, and lease expiry. Other users may continue on healthy replicas. Stop and verify or destroy the enclosing sandbox before restarting and follow [exact-attempt recovery](ai-analyst-visual-queue.md#recover-one-fenced-render-attempt). If the guard is killed before it can reap, or the kernel cannot terminate a stuck process, only platform-wide teardown is a reliable backstop; `tini` alone is not a resource cap or a guarantee of killing detached descendants. Abrupt app shutdown can leave a job's private tmpfs scratch directory; remove only the owned scratch after confirming sandbox termination.

## Supervisor: dependencies and proof

Run from this commit, under the actual unprivileged app account, in a dedicated disposable environment with no unrelated same-UID workloads. On a Debian/Ubuntu image without tooling, the infrastructure operator may provision ordinary packages (outside app startup):

```sh
apt-get update
apt-get install -y build-essential linux-libc-dev fonts-dejavu-core postgresql-16 postgresql-client-16 iproute2
```

Use the host's supported PostgreSQL package/version if 16 is not in its repos (adjust `PG_BIN`). Install the compatible Chromium OS libraries from the pinned Playwright `install-deps --dry-run chromium` list, as an operator; do not change kernel policies or privileges. Node 24.14.1, npm, and pnpm 12.3.4 must be on the non-root account's PATH. A root-only SSH checkout such as `/root/projects/umami-visual-queue-04` is not suitable directly. Stage a clean copy of the exact commit in that account's own accessible workspace; do not open permissions on `/root` and do not run the proof, app, or `initdb` as root.

```sh
id -u                                    # must not be 0
node --version
command -v cc
stat -fc %T /dev/shm                     # must be tmpfs, writable, sufficient space
node scripts/ai/verifier/landlock-preflight.mjs --platform-managed
npm ci --prefix deploy/analyst-verifier --ignore-scripts --no-audit --no-fund
work=$(mktemp -d /tmp/umami-landlock-platform.XXXXXX)
export PLAYWRIGHT_BROWSERS_PATH="$work/browsers"
node deploy/analyst-verifier/node_modules/playwright-core/cli.js install chromium --only-shell
node scripts/ai/verifier/stage-bubblewrap.mjs "$work/runtime" "$PLAYWRIGHT_BROWSERS_PATH" landlock
node scripts/ai/verifier/landlock-proof.mjs "$work/runtime" --platform-managed
```

The preflight checks Landlock ABI ≥4, actual syscall denial, readable proc child lists, pidfd signalling, and guard startup primitives including `PR_SET_DUMPABLE`, parent-death/subreaper controls, `setsid`, `close_range`, timer/pipe creation, and the worker's rlimits and capability drop. A denied mandatory primitive is a stop condition, not a reason to relax confinement. The proof adds synthetic file/env/process, loopback, detached-child cancellation/expiry, unconfirmed-cleanup and 12-widget renderer checks. It cannot assert provider quality or qualify the platform's resource limits. If `pidfd`, `/proc` child enumeration, filesystem confinement, or Chromium are blocked, stop; no insecure fallback. Read-only cgroup2 alone is not disqualifying for this mode. Altare, Codespace and Cloudera/CML still require their own accepted proof and fixture runs.

## Supervisor: native PostgreSQL integrated fixture

Follow [the disposable native PostgreSQL setup in section 3](ai-analyst-docker-free.md#3-docker-free-built-app-fixture-supervisor-run) including workspace dependencies, pinned Pi, the fixture UI Chromium, Prisma generation, and the owned `127.0.0.1:25432/ai_synthetic` cluster. Use this app invocation **in that cluster block** instead of the Bubblewrap command:

```sh
ANALYST_FIXTURE_BUILT=1 ANALYST_FIXTURE_VISUAL_QUEUE=1 \
  ANALYST_FIXTURE_VISUAL_INSPECTION=1 ANALYST_FIXTURE_PORT=3341 \
  ANALYST_FIXTURE_OVERLAP_PORT=3342 ANALYST_FIXTURE_NODE_OPTIONS=--max-old-space-size=4096 \
  ANALYST_FIXTURE_LANDLOCK_PLATFORM_RUNTIME="$work/runtime" \
  node scripts/ai/analyst-fixture/app.mjs
```

Unset `ANALYST_FIXTURE_SCHEMA_ONLY`, `ANALYST_FIXTURE_LANDLOCK_RUNTIME`, `ANALYST_FIXTURE_LANDLOCK_CGROUP`, and `ANALYST_FIXTURE_BUBBLEWRAP_RUNTIME` in this lane. It never calls Docker. Both app ports must be free. The launcher verifies migrations 30–33, challenges each app invocation before fixture traffic, and uses two built worker processes sharing the owned namespace. It requires two different users at the private native canvas gates with a second chat's request from the first user still queued, then checks again after both cleanups but before screenshot handoff. All three must reach `inspected`, each with one result in its own chat. Require all three markers: `Ticket 04: two native replicas`, `Ticket 04: real Landlock platform-managed render`, and `Ticket 04: same-schema PostgreSQL concurrency and inspection regression suite passed`.

A schema-only single-worker pass is separate engineering evidence, not migration or overlap acceptance. The reported Altare `ENOSYS` is separate from the earlier Codespace schema-only pass; rerun primitive and worker proof per environment. Migration-backed overlap, Cloudera/CML and a live provider are not qualified by those results. None of these checks attest to per-render aggregate limits.

For a long-lived built app, use the [existing queue settings](ai-analyst-visual-queue.md), set `AI_ANALYST_VERIFIER_LAUNCHER=landlock-platform` and `AI_ANALYST_VERIFIER_RUNTIME` to the absolute staged runtime, and leave `AI_ANALYST_VERIFIER_CGROUP` **unset**. All other deployment and image/source gates still apply. To roll back, disable queue/worker admission, verify platform cleanup, then restart. This runbook does not authorize live deployment.
