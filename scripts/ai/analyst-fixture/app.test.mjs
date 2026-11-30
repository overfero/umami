// Env-canary: Next's own loader must find nothing in the sanitized fixture project even when the
// checkout holds every .env variant Next auto-loads.
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  cleanupFixtureProject,
  fixtureEnv,
  installFixtureDependencies,
  sanitizedProject,
  systemTemp,
  writeReceipt,
} from './app.mjs';
import { withOwnedFixtureStartup } from './startup.mjs';

const require = createRequire(import.meta.url);
const nextEnv = require(
  require.resolve('@next/env', { paths: [require.resolve('next/package.json')] }),
);
const CANARY = ['.env', '.env.local', '.env.development', '.env.development.local'];
const KEY = 'UMAMI_FIXTURE_ENV_CANARY';

function fakeCheckout() {
  const dir = mkdtempSync(join(tmpdir(), 'canary-checkout-'));
  for (const entry of [
    'next.config.ts',
    'package.json',
    'tsconfig.json',
    'postcss.config.js',
    'prisma.config.ts',
  ])
    cpSync(resolve(entry), join(dir, entry));
  for (const entry of ['prisma', 'scripts/ai/analyst-fixture'])
    cpSync(resolve(entry), join(dir, entry), { recursive: true });
  const queue = 'src/lib/ai/assistant/analyst/render-queue';
  mkdirSync(join(dir, queue), { recursive: true });
  cpSync(resolve(queue, 'offline-vision.mjs'), join(dir, queue, 'offline-vision.mjs'));
  mkdirSync(join(dir, 'public'));
  for (const name of CANARY) {
    writeFileSync(join(dir, name), `${KEY}=leaked\nAI_PROVIDER_KEY=sk-canary\n`);
    writeFileSync(join(dir, 'src', name), `${KEY}=leaked\n`);
  }
  symlinkSync(resolve('node_modules'), join(dir, 'node_modules'));
  return dir;
}

function load(dir) {
  delete process.env[KEY];
  delete process.env.AI_PROVIDER_KEY;
  delete process.env.__NEXT_PROCESSED_ENV;
  const { loadedEnvFiles } = nextEnv.loadEnvConfig(dir, true, { info() {}, error() {} }, true);
  return { loadedEnvFiles, canary: process.env[KEY], key: process.env.AI_PROVIDER_KEY };
}

test('control: Next auto-loads the canary from the checkout itself', () => {
  const checkout = fakeCheckout();
  try {
    const { loadedEnvFiles, canary, key } = load(checkout);
    assert.equal(canary, 'leaked');
    assert.equal(key, 'sk-canary');
    assert.equal(loadedEnvFiles.length, 4);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
});

test('sanitized fixture project: no .env file copied, Next loads nothing', () => {
  const checkout = fakeCheckout();
  const project = sanitizedProject(checkout, 'ab'.repeat(32));
  try {
    for (const name of CANARY) {
      assert.equal(existsSync(join(project, name)), false);
      assert.equal(existsSync(join(project, 'src', name)), false);
    }
    const { loadedEnvFiles, canary, key } = load(project);
    const config = readFileSync(join(project, 'next.config.ts'), 'utf8');
    assert.match(config, /config\.cache = false; config\.parallelism = 1/);
    assert.doesNotMatch(config, /config\.devtool = false/);
    assert.doesNotMatch(
      readFileSync(join(checkout, 'next.config.ts'), 'utf8'),
      /config\.devtool = false/,
    );
    assert.doesNotMatch(config, /onDemandEntries/);
    assert.doesNotMatch(readFileSync(join(checkout, 'next.config.ts'), 'utf8'), /onDemandEntries/);
    assert.deepEqual(loadedEnvFiles, []);
    assert.equal(canary, undefined);
    assert.equal(key, undefined);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test('child env is an explicit allowlist with no live provider keys', () => {
  const env = fixtureEnv({
    dir: '/fixture',
    port: '3327',
    nonce: 'ab'.repeat(32),
    piRoot: '/pi',
    verifier: false,
  });
  for (const key of [
    'AI_PROVIDER',
    'AI_MODEL',
    'AI_BASE_URL',
    'AI_PROVIDER_KEY',
    'AI_ENABLED',
    'AI_ANALYST_VERIFIER_ENABLED',
  ])
    assert.equal(env[key], undefined);
  assert.equal(env.NODE_ENV, 'development');
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=2048');
  assert.equal(env.TMPDIR, '/fixture/.home');
  assert.equal(env.AI_OFFLINE_FIXTURE, 'analyst-synthetic-v1');
});

test('requesting a verifier without a staged runtime does not select a fallback', () => {
  const env = fixtureEnv({ dir: '/fixture', verifier: true });
  assert.equal(env.AI_ANALYST_VERIFIER_ENABLED, undefined);
  assert.equal(env.AI_ANALYST_VERIFIER_LAUNCHER, undefined);
});

test('Bubblewrap fixture forwards only its explicit runtime, never a Docker image', () => {
  const env = fixtureEnv({
    dir: '/fixture',
    port: '3327',
    nonce: 'ab'.repeat(32),
    piRoot: '/pi',
    verifier: true,
    verifierImage: 'wrong-image',
    verifierRuntime: '/operator/isolated-runtime',
    built: true,
    visualQueue: true,
    inspect: true,
  });
  assert.equal(env.AI_ANALYST_RENDER_WORKER_ENABLED, undefined);
  assert.equal(env.AI_ANALYST_INSPECTION_WORKER_ENABLED, undefined);
  assert.equal(env.AI_ANALYST_VERIFIER_ENABLED, 'true');
  assert.equal(env.AI_ANALYST_VERIFIER_LAUNCHER, 'bubblewrap');
  assert.equal(env.AI_ANALYST_VERIFIER_RUNTIME, '/operator/isolated-runtime');
  assert.equal(env.AI_ANALYST_VERIFIER_IMAGE, undefined);
});

test('Bubblewrap restart enables both independent workers without live provider settings', () => {
  const env = fixtureEnv({
    dir: '/fixture',
    verifier: true,
    verifierRuntime: '/operator/isolated-runtime',
    built: true,
    visualQueue: true,
    inspect: true,
    renderWorker: true,
  });
  assert.equal(env.AI_ANALYST_RENDER_WORKER_ENABLED, 'true');
  assert.equal(env.AI_ANALYST_INSPECTION_WORKER_ENABLED, 'true');
  assert.equal(env.AI_OFFLINE_FIXTURE, 'analyst-synthetic-v1');
  for (const key of ['AI_ENABLED', 'AI_PROVIDER_KEY', 'AI_IMAGE_PREFLIGHT_PATH'])
    assert.equal(env[key], undefined);
});

test('no cgroup or legacy image settings reach the native fixture', () => {
  const env = fixtureEnv({
    dir: '/fixture',
    verifier: true,
    verifierRuntime: '/stage',
    verifierImage: 'wrong-image',
    verifierCgroup: '/sys/fs/cgroup/owned',
    built: true,
    visualQueue: true,
    inspect: true,
    renderWorker: true,
  });
  assert.equal(env.AI_ANALYST_VERIFIER_LAUNCHER, 'bubblewrap');
  assert.equal(env.AI_ANALYST_VERIFIER_RUNTIME, '/stage');
  assert.equal(env.AI_ANALYST_VERIFIER_CGROUP, undefined);
  assert.equal(env.AI_ANALYST_VERIFIER_IMAGE, undefined);
  assert.equal(env.AI_ANALYST_INSPECTION_WORKER_ENABLED, 'true');
  assert.equal(env.AI_PROVIDER_KEY, undefined);
});

test('native managed fixture starts both workers without Docker or cgroup settings', () => {
  const env = fixtureEnv({
    dir: '/fixture',
    verifier: true,
    verifierRuntime: '/stage',
    verifierImage: 'wrong-image',
    nativeManaged: true,
    built: true,
    visualQueue: true,
    inspect: true,
    renderWorker: true,
  });
  assert.equal(env.AI_ANALYST_VERIFIER_LAUNCHER, 'native-managed');
  assert.equal(env.AI_ANALYST_VERIFIER_RUNTIME, '/stage');
  assert.equal(env.AI_ANALYST_VERIFIER_CGROUP, undefined);
  assert.equal(env.AI_ANALYST_VERIFIER_IMAGE, undefined);
  assert.equal(env.AI_ANALYST_RENDER_WORKER_ENABLED, 'true');
  assert.equal(env.AI_ANALYST_INSPECTION_WORKER_ENABLED, 'true');
  assert.equal(env.AI_PROVIDER_KEY, undefined);
});

test('systemTemp ignores $TMPDIR (e.g. repo scratch) and refuses discovery ancestors', () => {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = resolve('.');
  try {
    const root = systemTemp();
    assert.ok(!root.startsWith(realpathSync(resolve('.'))), root);
    for (let dir = root; dir !== dirname(dir); dir = dirname(dir))
      assert.equal(existsSync(join(dir, '.pi')), false);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
  const poisoned = mkdtempSync(join(systemTemp(), 'poisoned-'));
  mkdirSync(join(poisoned, '.pi'));
  mkdirSync(join(poisoned, 'tmp'));
  try {
    assert.throws(
      () => systemTemp({ platform: 'darwin', confstr: () => join(poisoned, 'tmp') }),
      /discovery ancestor/,
    );
  } finally {
    rmSync(poisoned, { recursive: true, force: true });
  }
});

test('flags-off mode leaves analyst, offline runtime and verifier flags unset', () => {
  const env = fixtureEnv({
    dir: '/fixture',
    port: '3327',
    nonce: 'ab'.repeat(32),
    piRoot: '/pi',
    verifier: true,
    flagsOff: true,
  });
  for (const key of [
    'AI_ANALYST_ENABLED',
    'AI_OFFLINE_FIXTURE',
    'AI_OFFLINE_FIXTURE_NONCE',
    'AI_PI_ROOT',
    'AI_ANALYST_VERIFIER_ENABLED',
    'AI_ANALYST_VERIFIER_LAUNCHER',
    'AI_PROVIDER',
  ])
    assert.equal(env[key], undefined, key);
  assert.equal(env.DATABASE_URL.endsWith('schema=analyst_fixture'), true);
});

test('launcher receipt binds root, nonce hash, provider hash and BUILD_ID; never the nonce', () => {
  const checkout = fakeCheckout();
  const nonce = 'ab'.repeat(32);
  const project = sanitizedProject(checkout, nonce);
  try {
    assert.ok(basename(project).startsWith('umami-analyst-fixture-'));
    writeReceipt(project, nonce, 'build-1');
    const raw = readFileSync(join(project, '.analyst-fixture-receipt.json'), 'utf8');
    const receipt = JSON.parse(raw);
    assert.equal(raw.includes(nonce), false);
    assert.equal(receipt.root, realpathSync(project));
    assert.equal(receipt.buildId, 'build-1');
    assert.match(receipt.providerSha256, /^[0-9a-f]{64}$/);
    assert.match(receipt.visionSha256, /^[a-f0-9]{64}$/);
    assert.ok(Date.now() - receipt.issuedAt < 60_000);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test('built fixture resolves Next and workspace artifacts within its own project', () => {
  const nonce = 'ef'.repeat(32);
  const project = sanitizedProject(resolve('.'), nonce, { localDependencies: true });
  try {
    installFixtureDependencies(project);
    const localRequire = createRequire(join(project, 'package.json'));
    for (const dependency of ['next/package.json', '@umami/api-client', '@umami/mcp']) {
      assert.ok(
        realpathSync(localRequire.resolve(dependency)).startsWith(`${project}/`),
        dependency,
      );
    }
    const mcpRequire = createRequire(join(project, 'packages/mcp/package.json'));
    assert.equal(
      mcpRequire.resolve('@umami/api-client'),
      localRequire.resolve('@umami/api-client'),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('clean success removes only its owned project after database cleanup', async () => {
  const checkout = fakeCheckout();
  const nonce = 'ab'.repeat(32);
  const project = sanitizedProject(checkout, nonce);
  const unrelated = sanitizedProject(checkout, 'cd'.repeat(32));
  try {
    let databaseCleaned = false;
    await withOwnedFixtureStartup({
      ports: ['3363'],
      provision: () => ({ databaseUrl: fixtureEnv({ dir: project }).DATABASE_URL }),
      run: async () => {},
      cleanup: () => {
        databaseCleaned = true;
      },
      success: ({ databaseUrl }) => {
        assert.equal(databaseCleaned, true);
        cleanupFixtureProject(project, nonce, databaseUrl);
      },
    });
    assert.equal(existsSync(project), false);
    assert.equal(existsSync(unrelated), true);
  } finally {
    for (const dir of [project, unrelated, checkout]) rmSync(dir, { recursive: true, force: true });
  }
});

test('failed run or database cleanup retains compiler traces; foreign ownership refuses removal', async () => {
  const checkout = fakeCheckout();
  const nonce = 'ab'.repeat(32);
  const project = sanitizedProject(checkout, nonce);
  const databaseUrl = fixtureEnv({ dir: project }).DATABASE_URL;
  try {
    writeFileSync(join(project, 'compiler.log'), 'failed compiler trace');
    for (const failure of ['run', 'database']) {
      await assert.rejects(
        withOwnedFixtureStartup({
          ports: ['3363'],
          provision: () => ({ databaseUrl }),
          run: () => {
            if (failure === 'run') throw Error('compiler failed');
          },
          cleanup: () => {
            if (failure === 'database') throw Error('database ownership failed');
          },
          success: () => cleanupFixtureProject(project, nonce, databaseUrl),
        }),
        /failed/,
      );
      assert.equal(readFileSync(join(project, 'compiler.log'), 'utf8'), 'failed compiler trace');
    }
    assert.throws(() => cleanupFixtureProject(project, 'cd'.repeat(32), databaseUrl), /ownership/);
    assert.equal(existsSync(project), true);
    const receiptPath = join(project, '.analyst-fixture-receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    writeFileSync(receiptPath, JSON.stringify({ ...receipt, root: checkout }));
    assert.throws(() => cleanupFixtureProject(project, nonce, databaseUrl), /ownership/);
    assert.equal(existsSync(project), true);
  } finally {
    for (const dir of [project, checkout]) rmSync(dir, { recursive: true, force: true });
  }
});

test('built mode runs NODE_ENV=production with the same allowlist', () => {
  const env = fixtureEnv({
    dir: '/f',
    port: '3341',
    nonce: 'ab'.repeat(32),
    piRoot: '/pi',
    built: true,
  });
  assert.equal(env.NODE_ENV, 'production');
  for (const key of ['AI_PROVIDER', 'AI_PROVIDER_KEY', 'AI_ENABLED'])
    assert.equal(env[key], undefined);
});
