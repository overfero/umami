# Install Umami and the visual verifier without Docker

Run Umami as a long-lived Node service with native or managed PostgreSQL. Use `native-managed` for a single Cloudera CML application sandbox. It runs the pinned Chromium Headless Shell without Docker, Landlock, seccomp rules from Umami, systemd, or nested namespaces. **There is no extra OS file or network isolation between the worker and Umami.** The worker runs as the same non-root account with a clean environment, private stdio, render deadlines and process cleanup. A clean environment and Playwright request filtering do not stop that account from reading accessible files or opening sockets. Use only a dedicated, trusted sandbox with platform-level resource and egress controls; do not allow arbitrary pages or unrelated workloads under the same account. Bubblewrap remains an explicit native option for hosts that support it. Unsupported settings or startup failures never trigger a fallback.

## 1. Check the environment

Use a dedicated non-root service account on glibc-based Linux x86-64. Make Node 24.14.1, npm and pnpm 12.3.4 available on its `PATH`. Install a C compiler with libc and Linux headers, DejaVu fonts, and the Chromium libraries for your distribution. Use a supported PostgreSQL server (PostgreSQL 16 was used for native integration tests). You need writable `/dev/shm` and a supervisor that can stop the entire sandbox if the worker cannot prove cleanup. Do not run Chromium or the app as root.

Run these commands from the release checkout **as the actual Umami account**, before provisioning a public service:

```sh
node scripts/ai/verifier/landlock-preflight.mjs --native-managed
```

This mode does not call `PR_SET_DUMPABLE`. It still requires Linux process supervision primitives such as child subreaping and pidfds. Run the proof in the exact Cloudera CML application runtime; a pass elsewhere does not qualify it. Do not bypass the preflight or expose the service as a fully working visual deployment if the worker fails qualification.

For the exact browser dependency list, after preflight run `npm ci --prefix deploy/analyst-verifier --ignore-scripts --no-audit --no-fund` and `node deploy/analyst-verifier/node_modules/playwright-core/cli.js install-deps --dry-run chromium`. Have the platform operator provision any missing libraries. Then stage and run the synthetic process cleanup and screenshot proof:

```sh
install -d -m 700 "$HOME/umami-runtime"
work=$(mktemp -d "$HOME/umami-runtime/release.XXXXXXXX")
sh scripts/ai/verifier/setup-native.sh "$work"
```

Keep the printed runtime path at that location. It contains no provider credentials. Use a new directory for each release and retain the old stage until its workers have drained.

## 2. Build and configure the server

Use a clean checkout at the exact public release commit. Create an empty, dedicated PostgreSQL database and role, or back up an existing database and drain **all** old render and inspection workers before upgrading. See the [migration and rollback instructions](ai-analyst-visual-queue.md#render-queue) before applying migration 33.

Set `DATABASE_URL` and a fresh `APP_SECRET` (generate with `openssl rand -hex 32`) using your supervisor's secret store or a private file outside the repository. Use a trusted TLS connection for a remote PostgreSQL service. Do not reuse demo credentials or commit secrets.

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

Leave `AI_ANALYST_VERIFIER_CGROUP` unset for this mode. Configure the trusted HTTPS vision gateway (`AI_PROVIDER`, `AI_MODEL`, `AI_BASE_URL`, `AI_EGRESS_ORIGINS`, `AI_PROVIDER_KEY`, and optional reasoning level) via the [AI runtime guide](ai-runtime.md). Automatic inspection also needs the operator-approved `AI_IMAGE_PREFLIGHT_PATH` and `AI_IMAGE_PREFLIGHT_SHA256` for the exact build and gateway. A local worker proof, expired receipt, or synthetic fixture does not grant live image access. See the [inspection release checks](ai-analyst-visual-queue.md#inspection).

## 3. Start privately and verify before opening access

```sh
pnpm exec next start --hostname 127.0.0.1 --port "$PORT"
```

Have your service supervisor run that command as the dedicated user from the built checkout. Keep `PORT` identical to the listener so the renderer's private canvas transport works. Put HTTPS and a streaming-capable reverse proxy in front of it, or use the platform's approved ingress. First rotate the default admin password on a new database while access is still private.

Check `/api/heartbeat`, log in, create a board on synthetic data, and request visual verification. Confirm that a screenshot is rendered, its actual inspection result appears in the originating chat after reopening it, and stale revisions are not accepted. An `inspected` result may still report visual issues. One user can have only one active visual check, including inspection; different users can progress concurrently, subject to worker capacity. Only expose the service after these checks pass on the target runtime. For reproducible synthetic validation with native PostgreSQL and no live provider, follow the [disposable PostgreSQL runbook](ai-analyst-docker-free.md#3-docker-free-built-app-fixture-supervisor-run). Replace `ANALYST_FIXTURE_BUBBLEWRAP_RUNTIME` with `ANALYST_FIXTURE_NATIVE_RUNTIME="$work/runtime"` in that command. Omit `ANALYST_FIXTURE_SCHEMA_ONLY` and set `ANALYST_FIXTURE_OVERLAP_PORT=3342` to exercise the real migrations and two-worker admission.
