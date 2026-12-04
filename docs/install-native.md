# Install Umami without Docker

Run Umami as a long-lived Node service with native or managed PostgreSQL. Board screenshots are rendered in the requesting browser, not in the CML application runtime. No server browser, guard binary, or Docker is required.

## 1. Check the environment

Use a dedicated non-root service account. Make Node 24.14.1, npm and pnpm 12.3.4 available on its `PATH`, using approved package sources or caches. Use an approved PostgreSQL instance. For CML, test from the actual application ingress in a user browser, with the capture frame and its private upload on the same origin as chat.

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
AI_ANALYST_VERIFIER_ENABLED=true
PORT=3000
```

No launcher, runtime path, or worker flags are needed. Configure the trusted HTTPS vision gateway (`AI_PROVIDER`, `AI_MODEL`, `AI_BASE_URL`, `AI_EGRESS_ORIGINS`, `AI_PROVIDER_KEY`, and optional reasoning level) via the [AI runtime guide](ai-runtime.md). Screenshot delivery to the Assistant needs the operator-approved `AI_IMAGE_PREFLIGHT_PATH` and `AI_IMAGE_PREFLIGHT_SHA256` for the exact build and gateway. Follow [Vision preflight for this build](ai-analyst-vision-preflight.md) before enabling image delivery. New chat jobs use the Assistant's model, not a separate inspection worker. Apply queue migrations through `36_add_browser_capture` before startup; follow the [queue migration checklist](ai-analyst-visual-queue.md#render-queue). A local worker proof, expired receipt, or controlled-provider fixture does not grant live image access.

## 4. Start privately and verify before opening access

```sh
pnpm exec next start --hostname 127.0.0.1 --port "$PORT"
```

Have your service supervisor run that command as the dedicated user from the built checkout. Put HTTPS and a streaming-capable reverse proxy in front of it, or use the platform's approved ingress. Allow same-origin capture and private uploads up to about 8 MiB. First rotate the default admin password on a new database while access is still private.

Check `curl --fail --silent --show-error "http://127.0.0.1:$PORT/api/heartbeat"` on the host. Log in, create a board on synthetic data, and request visual verification in Assistant. Confirm queued/rendering progress, then ask the Assistant to describe a visible property of the saved synthetic board using the screenshot returned in the same turn. Confirm its response is visible after reopening, that screenshots are not replayed, and that stale revisions are not accepted. A `rendered` status is not a visual verdict. One user can have only one active visual check, including inspection; different users can progress concurrently, subject to worker capacity. Only expose the service after these checks pass on the target runtime. The browser capture tests exercise desktop and narrow render layout and canvas pixels with synthetic inputs; they do not qualify the model or ingress.

## 5. Optional: connect Kedai Demo and publish a temporary share

Use a **separate synthetic preview** if sharing through zrok; do not expose the production dashboard through an unauthenticated public tunnel. From that preview's **Websites** settings, create a `Kedai Demo` website and copy its new website ID. Use the preview collector's own tracker script and point the Kedai demo relay at that same preview's `/api/send`. Replace the old website ID in the demo. The browser should load the tracker and send events through the demo's own origin; do not point browsers at a separate zrok share with a browser interstitial. Keep the relay fixed to the approved preview collector; do not expose a generic forwarding proxy.

After the demo server is healthy locally, run `zrok share public http://127.0.0.1:3230` on the host with zrok already provisioned. Open the resulting URL in a browser, accept **Visit Share** if prompted, generate a pageview and synthetic cart/checkout events, and verify they arrive on the new `Kedai Demo` website in Umami Realtime. A reachable demo URL alone does not establish tracking. Keep the share process supervised and stop it when the preview ends.
