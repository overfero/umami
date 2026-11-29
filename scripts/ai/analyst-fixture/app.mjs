// Synthetic analyst app on its own loopback port, booted from a SANITIZED fixture project:
// a fresh temp directory holding only allowlisted sources (never any .env* file), so Next's
// automatic .env loading (and the `dotenv/config` import in next.config.ts) has nothing to
// discover. The child receives an explicit env allowlist: no host secrets or credentials.
// The assistant runs the synthetic-only offline provider (no live provider, no fallback), and
// the verifier uses either the explicitly staged Linux runtime or the optional Docker launcher.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { provisionFixtureDatabase, cleanupFixtureDatabase } from './database.mjs';
import { fixtureSchema } from '../../../src/lib/ai/fixture-database.mjs';
import {
  withOwnedFixtureStartup,
  assertFixturePortsFree,
  waitForFixtureReady,
} from './startup.mjs';
import { validateBubblewrapRuntime } from '../../../src/lib/analyst-verifier/bubblewrap.mjs';
import {
  validateLandlockRuntime,
  validateLandlockCgroup,
} from '../../../src/lib/analyst-verifier/landlock.mjs';

export const FIXTURE_DATABASE =
  'postgresql://ai_synthetic@127.0.0.1:25432/ai_synthetic?schema=analyst_fixture';
const ENTRIES = [
  'src',
  'public',
  'prisma',
  'scripts/ai',
  'next.config.ts',
  'package.json',
  'tsconfig.json',
  'postcss.config.js',
  'prisma.config.ts',
];
const isEnvFile = name => /^\.env(\..*)?$|\.env\./.test(name);

/**
 * Platform system temp, chosen WITHOUT trusting $TMPDIR (a lane may point it inside the repo,
 * whose ancestors hold .pi/.agents discovery dirs). macOS: the per-user confstr temp; Linux:
 * /tmp. The root must be a real directory owned by us or root-sticky, and no ancestor of it may
 * contain .pi or .agents/skills (the native discovery guard stays unchanged and would refuse).
 */
export function systemTemp({ platform = process.platform, confstr = darwinUserTemp } = {}) {
  const root = realpathSync(platform === 'darwin' ? confstr() : '/tmp');
  const stat = statSync(root);
  const uid = process.getuid();
  if (!stat.isDirectory() || !(stat.uid === uid || (stat.uid === 0 && stat.mode & 0o1000)))
    throw new Error(`Refusing untrusted system temp: ${root}`);
  for (let dir = root; ; dir = dirname(dir)) {
    for (const probe of ['.pi', '.agents/skills'])
      if (existsSync(join(dir, probe)))
        throw new Error(`Refusing system temp with discovery ancestor: ${join(dir, probe)}`);
    if (dirname(dir) === dir) break;
  }
  return root;
}
function darwinUserTemp() {
  const out = spawnSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' });
  const dir = out.stdout?.trim();
  if (out.status !== 0 || !dir || !isAbsolute(dir)) throw new Error('No system temp');
  return dir;
}

/** Builds the sanitized project; refuses if any .env* file would be copied. */
export function sanitizedProject(checkout, nonce, { localDependencies = false } = {}) {
  const dir = mkdtempSync(join(systemTemp(), 'umami-analyst-fixture-'));
  for (const entry of ENTRIES)
    cpSync(join(checkout, entry), join(dir, entry), {
      recursive: true,
      dereference: true,
      filter: source => !isEnvFile(basename(source)) && !source.includes('/node_modules'),
    });
  // Limit webpack's development footprint only in this disposable copy. Do not
  // retain every compiled route: that exhausted heap/swap with two dev instances.
  const config = join(dir, 'next.config.ts');
  const source = readFileSync(config, 'utf8');
  if (!source.includes('reactStrictMode: false,')) throw new Error('Fixture config anchor missing');
  writeFileSync(
    config,
    source.replace(
      'reactStrictMode: false,',
      'reactStrictMode: false,\n  webpack: (config) => { config.cache = false; config.parallelism = 1; return config; },',
    ),
  );
  if (localDependencies) {
    // A real workspace install keeps all trace inputs under the Next project root. Never
    // repair standalone output by copying arbitrary dependencies from the build host.
    for (const entry of ['packages', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'])
      cpSync(join(checkout, entry), join(dir, entry), {
        recursive: true,
        filter: source =>
          !isEnvFile(basename(source)) && !['node_modules', 'dist'].includes(basename(source)),
      });
  } else {
    // Development-only shortcut, explicitly not release packaging evidence.
    symlinkSync(realpathSync(join(checkout, 'node_modules')), join(dir, 'node_modules'));
  }
  mkdirSync(join(dir, '.home'));
  writeReceipt(dir, nonce);
  const leaked = readdirSync(dir, { recursive: true }).filter(
    p => !String(p).startsWith('node_modules') && isEnvFile(basename(String(p))),
  );
  if (leaked.length) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`Refusing: env files in fixture project: ${leaked}`);
  }
  return dir;
}

export function installFixtureDependencies(dir) {
  for (const args of [['install', '--offline', '--frozen-lockfile'], ['build:packages']]) {
    const result = spawnSync('npx', ['--yes', 'pnpm@12.3.4', ...args], {
      cwd: dir,
      stdio: 'inherit',
      timeout: 180_000,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: '1' },
    });
    if (result.status !== 0) throw new Error(`Fixture pnpm ${args[0]} failed (${result.status})`);
  }
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
/**
 * Launcher-owned synthetic marker (runtime.ts offlineFixtureRuntime verifies every field): binds
 * the nonce by hash, this exact root, the packaged provider file and its issue time; in built
 * mode also the BUILD_ID of the Next build made here. Only this launcher writes it.
 */
export function writeReceipt(dir, nonce, buildId, databaseUrl = FIXTURE_DATABASE) {
  writeFileSync(
    join(dir, '.analyst-fixture-receipt.json'),
    JSON.stringify({
      mode: 'analyst-synthetic-v1',
      nonceSha256: sha256(nonce),
      root: realpathSync(dir),
      providerSha256: sha256(
        readFileSync(join(dir, 'scripts/ai/analyst-fixture/offline-provider.mjs')),
      ),
      visionSha256: sha256(
        readFileSync(join(dir, 'src/lib/ai/assistant/analyst/render-queue/offline-vision.mjs')),
      ),
      issuedAt: Date.now(),
      databaseUrl,
      schema: fixtureSchema(databaseUrl),
      ...(buildId ? { buildId } : {}),
    }),
    { mode: 0o600 },
  );
}

function readFixtureReceipt(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, '.analyst-fixture-receipt.json'), 'utf8'));
  } catch {
    throw new Error('Missing or invalid fixture ownership receipt');
  }
}

/** Removes only the invocation's real, receipt-bound temp root; callers first clean its DB. */
export function cleanupFixtureProject(dir, nonce, databaseUrl) {
  const root = realpathSync(dir);
  const receipt = readFixtureReceipt(root);
  if (
    root !== dir ||
    dirname(root) !== systemTemp() ||
    !basename(root).startsWith('umami-analyst-fixture-') ||
    statSync(root).uid !== process.getuid() ||
    receipt.root !== root ||
    receipt.nonceSha256 !== sha256(nonce) ||
    receipt.databaseUrl !== databaseUrl
  )
    throw new Error('Fixture project ownership mismatch');
  rmSync(root, { recursive: true });
}

/**
 * `built`: production Next build/start of the sanitized project (NODE_ENV=production); the
 * offline runtime then additionally requires the receipt's BUILD_ID binding.
 * `flagsOff`: explicit synthetic default-off mode (AI_ANALYST_ENABLED and the verifier flag unset,
 * so lifecycle creation is disabled while saved-analysis execution stays available). The offline
 * fixture runtime is analyst-only, so it is also omitted; there is no live fallback either way.
 */
export function fixtureEnv({
  dir,
  port,
  nonce,
  piRoot,
  verifier,
  flagsOff = false,
  built = false,
  databaseUrl = FIXTURE_DATABASE,
  verifierImage = undefined,
  verifierRuntime = undefined,
  verifierCgroup = undefined,
  platformManaged = false,
  visualQueue = false,
  renderWorker = false,
  inspect = false,
}) {
  return {
    PATH: process.env.PATH,
    // Fixture-owned home/tmp: Pi scratch ancestors never include shared host dirs like /tmp/.pi.
    HOME: join(dir, '.home'),
    TMPDIR: join(dir, '.home'),
    NODE_ENV: built ? 'production' : 'development',
    NODE_OPTIONS: process.env.ANALYST_FIXTURE_NODE_OPTIONS ?? '--max-old-space-size=2048',
    PORT: port,
    NEXT_TELEMETRY_DISABLED: '1',
    ...(visualQueue && !flagsOff ? { AI_ANALYST_RENDER_QUEUE_ENABLED: 'true' } : {}),
    ...(visualQueue && renderWorker && !flagsOff
      ? { AI_ANALYST_RENDER_WORKER_ENABLED: 'true' }
      : {}),
    ...(visualQueue && renderWorker && inspect && !flagsOff
      ? { AI_ANALYST_INSPECTION_WORKER_ENABLED: 'true' }
      : {}),
    DATABASE_URL: databaseUrl,
    PGOPTIONS: `-c search_path=${fixtureSchema(databaseUrl)}`,
    APP_SECRET: 'synthetic-analyst-fixture-only',
    ...(flagsOff
      ? {}
      : {
          AI_ANALYST_ENABLED: 'true',
          AI_OFFLINE_FIXTURE: 'analyst-synthetic-v1',
          AI_OFFLINE_FIXTURE_NONCE: nonce,
          AI_PI_ROOT: piRoot,
        }),
    ...(verifier && !flagsOff
      ? {
          AI_ANALYST_VERIFIER_ENABLED: 'true',
          ...(verifierRuntime
            ? {
                AI_ANALYST_VERIFIER_LAUNCHER: platformManaged
                  ? 'landlock-platform'
                  : verifierCgroup
                    ? 'landlock'
                    : 'bubblewrap',
                AI_ANALYST_VERIFIER_RUNTIME: verifierRuntime,
                ...(verifierCgroup ? { AI_ANALYST_VERIFIER_CGROUP: verifierCgroup } : {}),
              }
            : {
                AI_ANALYST_VERIFIER_LAUNCHER: 'docker',
                ...(verifierImage ? { AI_ANALYST_VERIFIER_IMAGE: verifierImage } : {}),
              }),
        }
      : {}),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = process.env.ANALYST_FIXTURE_PORT ?? '3327';
  const offPort = process.env.ANALYST_FIXTURE_FLAGS_OFF_PORT;
  const overlapPort = process.env.ANALYST_FIXTURE_OVERLAP_PORT;
  await assertFixturePortsFree([port, offPort, overlapPort]);
  const flagsOff = process.env.ANALYST_FIXTURE_FLAGS === 'off';
  const built = process.env.ANALYST_FIXTURE_BUILT === '1';
  const visualQueue = process.env.ANALYST_FIXTURE_VISUAL_QUEUE === '1';
  const inspect = process.env.ANALYST_FIXTURE_VISUAL_INSPECTION === '1';
  const bubblewrapRuntime = process.env.ANALYST_FIXTURE_BUBBLEWRAP_RUNTIME;
  const landlockRuntime = process.env.ANALYST_FIXTURE_LANDLOCK_RUNTIME;
  const landlockCgroup = process.env.ANALYST_FIXTURE_LANDLOCK_CGROUP;
  const platformRuntime = process.env.ANALYST_FIXTURE_LANDLOCK_PLATFORM_RUNTIME;
  const platformManaged = platformRuntime !== undefined;
  const landlock = landlockRuntime !== undefined;
  if (
    [platformManaged, landlock, bubblewrapRuntime !== undefined].filter(Boolean).length > 1 ||
    (!landlock && landlockCgroup !== undefined)
  )
    throw new Error('Select exactly one Docker-free verifier backend');
  const dockerFree = landlock || platformManaged || bubblewrapRuntime !== undefined;
  if (dockerFree && (!visualQueue || !inspect))
    throw new Error('The Docker-free fixture requires the built visual queue and inspection');
  if (inspect && !visualQueue) throw new Error('The inspection fixture requires the visual queue');
  if (visualQueue && (!built || flagsOff || offPort))
    throw new Error('The visual queue test requires one built flags-on fixture');
  const piRoot = process.env.AI_PI_ROOT;
  if (!piRoot && !flagsOff)
    throw new Error('AI_PI_ROOT (pinned Pi install) required for the offline turn');
  const verifierRuntime =
    landlock || platformManaged
      ? validateLandlockRuntime(platformManaged ? platformRuntime : landlockRuntime, {
          platformManaged,
        })
      : dockerFree
        ? validateBubblewrapRuntime(bubblewrapRuntime)
        : undefined;
  const verifierCgroup = landlock ? validateLandlockCgroup(landlockCgroup) : undefined;
  const schemaOnly = process.env.ANALYST_FIXTURE_SCHEMA_ONLY === '1';
  if (overlapPort && (!dockerFree || !built || !inspect || schemaOnly))
    throw new Error('Two-replica proof requires native render, inspection and real migrations');
  const verifier =
    !!verifierRuntime ||
    spawnSync('docker', ['image', 'inspect', 'umami-analyst-verifier:local'], { stdio: 'ignore' })
      .status === 0;
  if (visualQueue && !verifier) throw new Error('Missing restricted verifier fixture image');
  let verifierImage;
  if (visualQueue && !verifierRuntime) {
    verifierImage = spawnSync(
      'docker',
      ['image', 'inspect', '--format', '{{.Id}}', 'umami-analyst-verifier:local'],
      {
        encoding: 'utf8',
      },
    ).stdout?.trim();
    if (!/^sha256:[a-f0-9]{64}$/.test(verifierImage ?? ''))
      throw new Error('Missing pinned restricted verifier fixture image');
  }
  const nonce = randomBytes(32).toString('hex');
  const dir = sanitizedProject(resolve('.'), nonce, { localDependencies: built });
  if (built) installFixtureDependencies(dir);
  // The generated Prisma client is gitignored; generate it inside the sanitized project.
  const generated = spawnSync(join(dir, 'node_modules/.bin/prisma'), ['generate'], {
    cwd: dir,
    stdio: 'inherit',
    env: { PATH: process.env.PATH, HOME: '/tmp', DATABASE_URL: FIXTURE_DATABASE },
  });
  if (generated.status !== 0) throw new Error('prisma generate failed');
  await withOwnedFixtureStartup({
    ports: [port, offPort, overlapPort],
    provision: () => ({
      databaseUrl: provisionFixtureDatabase(dir, nonce.slice(0, 24), { schemaOnly }),
    }),
    cleanup: ({ databaseUrl }) => {
      const receipt = readFixtureReceipt(dir);
      if (
        receipt.root !== realpathSync(dir) ||
        receipt.databaseUrl !== databaseUrl ||
        receipt.nonceSha256 !== sha256(nonce)
      )
        throw new Error('Fixture cleanup receipt mismatch');
      cleanupFixtureDatabase(databaseUrl, receipt);
    },
    success: ({ databaseUrl }) => cleanupFixtureProject(dir, nonce, databaseUrl),
    run: async ({ databaseUrl }) => {
      writeReceipt(dir, nonce, undefined, databaseUrl);
      console.log(
        JSON.stringify({
          fixtureProject: dir,
          verifier,
          flagsOff,
          built,
          schemaOnly,
          schema: fixtureSchema(databaseUrl),
        }),
      );
      const env = {
        dir,
        port,
        nonce,
        piRoot,
        verifier,
        verifierImage,
        verifierRuntime,
        verifierCgroup,
        platformManaged,
        built,
        databaseUrl,
        visualQueue,
        inspect,
      };
      const next = join(dir, 'node_modules/.bin/next');
      const children = [];
      let restartWithWorker;
      let startOverlapWorker;
      const exits = new Map();
      const stopChild = async child => {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          child.kill('SIGTERM');
          const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
          try {
            await exits.get(child);
          } finally {
            clearTimeout(timer);
          }
        }
      };
      const stop = signal => {
        for (const child of children) child.kill(signal);
      };
      const onInterrupt = () => stop('SIGTERM');
      process.on('SIGINT', onInterrupt);
      process.on('SIGTERM', onInterrupt);
      const nextCli = join(dir, 'node_modules/next/dist/bin/next');
      if (overlapPort) mkdirSync(join(dir, '.visual-overlap'), { mode: 0o700 });
      const start = async (p, off, mode, sourceUrl, renderWorker = false) => {
        await assertFixturePortsFree([p]);
        const key = randomBytes(32).toString('hex');
        const child = spawn(
          process.execPath,
          [
            nextCli,
            mode,
            ...(mode === 'dev' ? ['--webpack'] : []),
            '--hostname',
            '127.0.0.1',
            '--port',
            p,
          ],
          {
            cwd: dir,
            stdio: 'inherit',
            env: {
              ...fixtureEnv({ ...env, port: p, flagsOff: off, renderWorker }),
              ...(sourceUrl ? { NEXT_PUBLIC_SOURCE_URL: sourceUrl } : {}),
              ANALYST_FIXTURE_START_KEY: key,
              ...(overlapPort && renderWorker ? { ANALYST_FIXTURE_OVERLAP: '1' } : {}),
            },
          },
        );
        children.push(child);
        exits.set(
          child,
          new Promise(resolve => {
            child.once('error', () => resolve({ code: 1 }));
            child.once('exit', (code, signal) => resolve({ code, signal }));
          }),
        );
        await waitForFixtureReady(p, child, key, mode === 'dev' ? 120_000 : undefined);
        return child;
      };
      try {
        if (built) {
          // next.config validateSourceUrl requires a source pointer in production (build AND start).
          const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
          const sourceUrl = `https://github.com/giovannirandykusuma/umami/tree/${head}`;
          // Build once, synthetic-only env (no host secrets); then start flags-on and, when asked,
          // a flags-off server from the SAME build. Production servers stay small, unlike dev.
          const build = spawnSync(next, ['build', '--webpack'], {
            cwd: dir,
            stdio: 'inherit',
            env: {
              ...fixtureEnv({ ...env, flagsOff: true }),
              NODE_OPTIONS: '--max-old-space-size=4096',
              BUILD_WORKERS: '1',
              NEXT_PUBLIC_SOURCE_URL: sourceUrl,
            },
          });
          if (build.status !== 0) throw new Error('next build failed');
          writeReceipt(
            dir,
            nonce,
            readFileSync(join(dir, '.next/BUILD_ID'), 'utf8').trim(),
            databaseUrl,
          );
          const first = await start(port, flagsOff, 'start', sourceUrl);
          if (offPort) await start(offPort, true, 'start', sourceUrl);
          restartWithWorker = async () => {
            await stopChild(first);
            await start(port, false, 'start', sourceUrl, true);
          };
          if (overlapPort)
            startOverlapWorker = () => start(overlapPort, false, 'start', sourceUrl, true);
        } else {
          await start(port, flagsOff, 'dev');
        }
        if (!children.length) throw new Error('Missing fixture child');
        if (visualQueue) {
          const { testVisualQueue } = await import('./visual-queue.mjs');
          await testVisualQueue({
            port,
            databaseUrl,
            restartWithWorker,
            startOverlapWorker,
            overlapDirectory: overlapPort ? join(dir, '.visual-overlap') : undefined,
            dockerFree,
            backend: platformManaged
              ? 'Landlock platform-managed'
              : landlock
                ? 'Landlock'
                : 'Bubblewrap',
            inspect,
          });
          // Database fault injection below needs exclusive ownership of claims in this namespace.
          await Promise.all(children.map(stopChild));
          const integration = spawnSync(
            resolve('node_modules/.bin/vitest'),
            ['run', 'src/lib/ai/assistant/analyst/render-queue/queue.integration.test.ts'],
            {
              cwd: resolve('.'),
              stdio: 'inherit',
              timeout: 120_000,
              env: {
                PATH: process.env.PATH,
                HOME: '/tmp',
                APP_SECRET: 'synthetic-analyst-fixture-only',
                ANALYST_QUEUE_DB_TEST: '1',
                DATABASE_URL: databaseUrl,
                PGOPTIONS: `-c search_path=${fixtureSchema(databaseUrl)}`,
              },
            },
          );
          if (integration.status !== 0)
            throw new Error(
              `Queue PostgreSQL integration failed (${integration.status ?? integration.signal})`,
            );
          if (dockerFree)
            console.log(
              'Ticket 04: same-schema PostgreSQL concurrency and inspection regression suite passed',
            );
          return;
        }
        const outcome = await Promise.race(exits.values());
        process.exitCode = outcome.code ?? 1;
        if (process.exitCode !== 0)
          throw new Error(`Fixture child failed (${outcome.code ?? outcome.signal})`);
      } finally {
        await Promise.all(children.map(stopChild));
        process.removeListener('SIGINT', onInterrupt);
        process.removeListener('SIGTERM', onInterrupt);
      }
    },
  });
}
