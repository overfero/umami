# Install Umami and the visual verifier without Docker

Run Umami as a long-lived Node service with native or managed PostgreSQL. Use `native-managed` for a single managed sandbox, such as a Cloudera CML application runtime that passes the worker proof below. It runs the pinned Chromium Headless Shell without Docker, Landlock, seccomp rules from Umami, systemd, or nested namespaces. **There is no extra OS file or network isolation between the worker and Umami.** The worker runs as the same non-root account with a clean environment, private stdio, render deadlines and process cleanup. A clean environment and Playwright request filtering do not stop that account from reading accessible files or opening sockets. Use only a dedicated, trusted sandbox with platform-level resource and egress controls; do not allow arbitrary pages or unrelated workloads under the same account. Bubblewrap remains an explicit native option for hosts that support it. Unsupported settings or startup failures never trigger a fallback.

## 1. Check the environment

Use a dedicated non-root service account on glibc-based Linux x86-64. Make Node 24.14.1, npm and pnpm 12.3.4 available on its `PATH`. Install a C compiler with libc and Linux headers, DejaVu fonts, and the Chromium libraries for your distribution. Use a supported PostgreSQL server (PostgreSQL 16 was used for native integration tests). You need writable `/dev/shm` and a supervisor that can stop the entire sandbox if the worker cannot prove cleanup. Do not run Chromium or the app as root.

Run these commands from the release checkout **as the actual Umami account**, before provisioning a public service:

```sh
node scripts/ai/verifier/landlock-preflight.mjs --native-managed
```

The `native-managed` setup builds a process-supervision-only guard: Landlock and seccomp code and headers are excluded at compile time, and the runtime does not contain a seccomp policy. It does not require `PR_SET_DUMPABLE` or pidfds. Chromium runs without an additional Umami filesystem, network, or namespace sandbox; the enclosing platform's policies still apply. It does require child subreaping, readable `/proc/self/task/<tid>/children` and `/proc/self/fd`, `waitid`, `waitpid`, and timerfds. If `close_range` is unavailable (`ENOSYS` or `EINVAL`), this mode closes inherited descriptors by enumerating its own `/proc/self/fd`. It signals only children confirmed by `waitid` without reaping them, and only `waitpid(ECHILD)` confirms the process tree is gone. A lost guard or unconfirmed cleanup still fences the attempt. Other guard modes do not use this compatibility path.

Run the proof in the exact Cloudera CML application runtime; a pass elsewhere does not qualify it. Do not bypass the preflight or expose the service as a fully working visual deployment if the worker fails qualification. If the guard exits on `SIGKILL`, retain the timestamp and exit status and ask the platform operator to check the corresponding pod/node events; a successful retry does not explain the interruption.

For the exact browser dependency list, after preflight run `npm ci --prefix deploy/analyst-verifier --ignore-scripts --no-audit --no-fund` and `node deploy/analyst-verifier/node_modules/playwright-core/cli.js install-deps --dry-run chromium`. Have the platform operator provision any missing libraries. Then stage and run the synthetic process cleanup and screenshot proof:

```sh
install -d -m 700 "$HOME/umami-runtime"
work=$(mktemp -d "$HOME/umami-runtime/release.XXXXXXXX")
sh scripts/ai/verifier/setup-native.sh "$work"
```

### Offline staging for managed CML pods

On a trusted provisioning host, prepare the exact locked `playwright-core` for `deploy/analyst-verifier/node_modules`, the matching Playwright Headless Shell cache (including `INSTALLATION_COMPLETE`), and a reviewed set of compatible ELF dependencies and fonts. Transfer them through an approved artifact channel and verify their published digests before use. The library directory must include `libfontconfig.so.1`, `libnssckbi.so`, `libsoftokn3.so`, and `libfreeblpriv3.so`; the font directory must contain regular `DejaVuSans.ttf`, `DejaVuSans-Bold.ttf`, `DejaVuSansMono.ttf`, and `DejaVuSerif.ttf` files. Use canonical absolute paths. Only point the stager at trusted inputs because `ldd` is used to resolve dependencies. This does not make a newer browser compatible with an older glibc: use a supported CML ML Runtime and do not swap in an arbitrary older browser.

```sh
sh scripts/ai/verifier/setup-native.sh "$work" --offline \
  /absolute/browser-cache /absolute/library-dir /absolute/font-dir
```

This command runs no package installs or browser downloads. It still needs Node, a native compiler/toolchain with Linux UAPI headers, and `/usr/bin/ldd` in the pod. If those are absent, provision them in an approved ML Runtime. It does not make the separate application dependency install offline; transfer those dependencies through the approved mirror/cache as well. Test a saved synthetic board with known chart labels from CML, not just `/api/heartbeat`: drain the Assistant stream, confirm the queue job exists, check real desktop/narrow capture contents privately, and verify one inspection outcome in the originating chat.

Keep `umami-run` for application files only. Do not put bisect artifacts or any guard binaries there. The setup script rejects a work directory inside `umami-run`; keep the qualified verifier guard at the printed runtime path under a separate private directory, such as `$HOME/umami-runtime`. Preflight compiles a temporary executable outside both directories and removes it when done. The verifier runtime contains no provider credentials. Use a new directory for each release and retain the old stage until its workers have drained.

## 2. Provision PostgreSQL and verify the application login

For a fresh installation, use a native PostgreSQL 16 service or provision managed PostgreSQL. For a same-sandbox server, bind PostgreSQL to `127.0.0.1` only. Use SCRAM rather than relying on Unix-socket `peer` authentication.

If the sandbox has no PostgreSQL service manager, run the following **once**, as a non-root database operator with the PostgreSQL binaries on `PATH`. Use a persistent directory on the platform's private volume in place of `$HOME/umami-pg` if the home directory is ephemeral. The first command must fail rather than reuse an existing cluster directory. `initdb -W` prompts for the database administrator password; this is separate from the Umami application password below.

```sh
umask 077
pgroot="$HOME/umami-pg"
mkdir -m 700 "$pgroot" &&
  initdb -D "$pgroot/data" -U umami_pg_admin --auth=scram-sha-256 -W &&
  pg_ctl -D "$pgroot/data" -l "$pgroot/postgres.log" -w \
    -o '-h 127.0.0.1 -p 5432' start
```

Configure your platform supervisor to keep that instance running across restarts (for a foreground command use `postgres -D "$pgroot/data" -h 127.0.0.1 -p 5432`; do not run it alongside the `pg_ctl` instance). For the above cluster connect as the database operator using `psql -X -W -h 127.0.0.1 -p 5432 -U umami_pg_admin -d postgres`. For a managed instance, connect as its provisioned administrator. Then run:

```sql
SET password_encryption = 'scram-sha-256';
CREATE ROLE umami LOGIN;
\password umami
CREATE DATABASE umami OWNER umami;
```

For a self-managed server, ensure a matching `pg_hba.conf` entry appears before broader matching rules, then reload PostgreSQL. Do not replace access rules for other databases:

```text
host  umami  umami  127.0.0.1/32  scram-sha-256
```

From the actual Umami account, verify the password and database over TCP before building. `psql` prompts for the password so it does not enter shell history:

```sh
psql -X -W -h 127.0.0.1 -p 5432 -U umami -d umami -v ON_ERROR_STOP=1 \
  -c 'select current_user, current_database()'
```

Use your actual port/host. For managed PostgreSQL use verified TLS and the operator-provided connection details. Set `DATABASE_URL` (for example `postgresql://umami:<url-encoded-password>@127.0.0.1:5432/umami`) and a fresh `APP_SECRET` (`openssl rand -hex 32`) in your supervisor's secret store or an owner-only file outside the repository. Do not reuse demo credentials or commit secrets.

For an upgrade, back up the database and drain **all** old render and inspection workers before migration. See the [migration and rollback instructions](ai-analyst-visual-queue.md#render-queue).

## 3. Build the exact release and configure the server

Check out the reviewed, public release SHA or tag (resolve tags to the commit), and use a clean tree. Verify `node --version` and `pnpm --version` in the same account and `PATH` the supervisor will use, including nested commands. If the build stops on a dependency security advisory, use a reviewed patched release; do not bypass the advisory or publish the output of a failed build.

```sh
export NEXT_PUBLIC_SOURCE_URL="https://github.com/overfero/umami/tree/$(git rev-parse HEAD)"
pnpm install --frozen-lockfile
npm ci --prefix scripts/ai/install --install-strategy=nested --ignore-scripts
export AI_PI_ROOT="$(realpath scripts/ai/install/node_modules/@earendil-works/pi-coding-agent)"
pnpm build
```

Use the appropriate public source URL if using another supported release origin. `pnpm build` runs the database check and normally applies migrations. Follow the [source offer rules](ai-source-compliance.md). Keep the built checkout, workspace dependencies and pinned Pi installation available to the running service; these commands do not use a minimal standalone copy.

Configure the server environment:

```dotenv
AI_ENABLED=true
AI_ANALYST_ENABLED=true
AI_ANALYST_RENDER_QUEUE_ENABLED=true
AI_ANALYST_RENDER_WORKER_ENABLED=true
AI_ANALYST_INSPECTION_WORKER_ENABLED=true
AI_ANALYST_VERIFIER_ENABLED=true
AI_ANALYST_VERIFIER_LAUNCHER=native-managed
AI_ANALYST_VERIFIER_RUNTIME=/absolute/path/printed/by/setup-native/runtime
PORT=3000
```

Leave `AI_ANALYST_VERIFIER_CGROUP` unset for this mode. Configure the trusted HTTPS vision gateway (`AI_PROVIDER`, `AI_MODEL`, `AI_BASE_URL`, `AI_EGRESS_ORIGINS`, `AI_PROVIDER_KEY`, and optional reasoning level) via the [AI runtime guide](ai-runtime.md). Automatic inspection needs the operator-approved `AI_IMAGE_PREFLIGHT_PATH` and `AI_IMAGE_PREFLIGHT_SHA256` for the exact build and gateway. Follow [Vision preflight for this build](ai-analyst-vision-preflight.md) before starting the inspector. A local worker proof, expired receipt, or controlled-provider fixture does not grant live image access.

## 4. Start privately and verify before opening access

```sh
pnpm exec next start --hostname 127.0.0.1 --port "$PORT"
```

Have your service supervisor run that command as the dedicated user from the built checkout. Keep `PORT` identical to the listener so the renderer's private canvas transport works. Put HTTPS and a streaming-capable reverse proxy in front of it, or use the platform's approved ingress. First rotate the default admin password on a new database while access is still private.

Check `curl --fail --silent --show-error "http://127.0.0.1:$PORT/api/heartbeat"` on the host. Log in, create a board on synthetic data, and request visual verification in Assistant. Confirm that a screenshot is rendered, its actual inspection result appears in the originating chat after reopening it, and stale revisions are not accepted. An `inspected` result may still report visual issues. One user can have only one active visual check, including inspection; different users can progress concurrently, subject to worker capacity. Only expose the service after these checks pass on the target runtime. For reproducible synthetic validation with native PostgreSQL and no live provider, follow the [disposable PostgreSQL runbook](ai-analyst-docker-free.md#3-docker-free-built-app-fixture-supervisor-run). Replace `ANALYST_FIXTURE_BUBBLEWRAP_RUNTIME` with `ANALYST_FIXTURE_NATIVE_RUNTIME="$work/runtime"` in that command. Omit `ANALYST_FIXTURE_SCHEMA_ONLY` and set `ANALYST_FIXTURE_OVERLAP_PORT=3342` to exercise the real migrations and two-worker admission.

## 5. Optional: connect Kedai Demo and publish a temporary share

Use a **separate synthetic preview** if sharing through zrok; do not expose the production dashboard through an unauthenticated public tunnel. From that preview's **Websites** settings, create a `Kedai Demo` website and copy its new website ID. Use the preview collector's own tracker script and point the Kedai demo relay at that same preview's `/api/send`. Replace the old website ID in the demo. The browser should load the tracker and send events through the demo's own origin; do not point browsers at a separate zrok share with a browser interstitial. Keep the relay fixed to the approved preview collector; do not expose a generic forwarding proxy.

After the demo server is healthy locally, run `zrok share public http://127.0.0.1:3230` on the host with zrok already provisioned. Open the resulting URL in a browser, accept **Visit Share** if prompted, generate a pageview and synthetic cart/checkout events, and verify they arrive on the new `Kedai Demo` website in Umami Realtime. A reachable demo URL alone does not establish tracking. Keep the share process supervised and stop it when the preview ends.
