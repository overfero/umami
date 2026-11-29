// Supported-host proof. No Next server, PostgreSQL, migration, provider or outside endpoint.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { once } from 'node:events';
import { createBubblewrapLauncher } from '../../../src/lib/analyst-verifier/launcher.mjs';
import { createVerifierPort } from '../../../src/lib/analyst-verifier/port.mjs';
import {
  startBubblewrap,
  validateBubblewrapRuntime,
} from '../../../src/lib/analyst-verifier/bubblewrap.mjs';

const runtime = validateBubblewrapRuntime(process.argv[2]);
const env = { PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` };
const property = (job, key) => {
  const result = spawnSync(
    '/usr/bin/systemctl',
    ['--user', 'show', '--value', `--property=${key}`, job.unit],
    {
      env,
      encoding: 'utf8',
      timeout: 2500,
    },
  );
  assert.equal(result.status, 0, 'user manager unavailable');
  return result.stdout.trim();
};
const cgroup = job => {
  const path = property(job, 'ControlGroup');
  assert.ok(path.startsWith('/user.slice/') && path.endsWith(`/${job.unit}`));
  return `/sys/fs/cgroup${path}`;
};
const read = (path, file) => readFileSync(join(path, file), 'utf8').trim();
function assertGone(path) {
  try {
    lstatSync(path);
  } catch (error) {
    assert.equal(error.code, 'ENOENT');
    return;
  }
  assert.match(read(path, 'cgroup.events'), /^populated 0$/m);
}
async function waitForReady(job) {
  let data = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Worker probe did not start')), 8000);
    function done(error) {
      clearTimeout(timer);
      job.proc.stdout.off('data', chunk);
      if (error) reject(error);
      else resolve();
    }
    function chunk(value) {
      data += value;
      if (data === 'ready\n') done();
      else if (!'ready\n'.startsWith(data)) done(new Error('Unexpected probe data'));
    }
    job.proc.stdout.on('data', chunk);
    job.proc.once('error', done);
    void job.closed.then(() => done(new Error('Worker probe exited before readiness')));
  });
}

const scratch = mkdtempSync('/tmp/umami-verifier-proof-');
const canary = join(scratch, 'host-file');
writeFileSync(canary, 'synthetic host secret', { mode: 0o644 });
process.env.UMAMI_WORKER_CANARY = 'synthetic host env';
let connections = 0;
const server = createServer(socket => {
  connections++;
  socket.destroy();
});
server.listen(0, '127.0.0.1');
const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
try {
  await once(server, 'listening');
  const probe = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const net = require('node:net');
    const { spawn } = require('node:child_process');
    (async () => {
      assert.equal(process.getuid(), 10001);
      assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^CapEff:\\s+0+$/m);
      assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^NoNewPrivs:\\s+1$/m);
      assert.match(fs.readFileSync('/proc/self/status', 'utf8'), /^Seccomp:\\s+2$/m);
      assert.equal(process.env.UMAMI_WORKER_CANARY, undefined);
      assert.equal(require('node:os').hostname(), 'verifier');
      assert.equal(fs.readFileSync('/proc/cmdline', 'utf8'), '');
      for (const p of ${JSON.stringify([canary, '/run/user', '/var/run/docker.sock', '/home', '/sys', `/proc/${sleeper.pid}/cmdline`])})
        assert.throws(() => fs.accessSync(p));
      assert.throws(() => fs.writeFileSync('/verifier/tamper', 'x'), { code: 'EROFS' });
      const f = fs.openSync('/tmp/bound', 'w');
      const block = Buffer.alloc(1024 ** 2);
      for (let i = 0; i < 128; i++) assert.equal(fs.writeSync(f, block), block.length);
      assert.throws(() => fs.writeSync(f, block), { code: 'ENOSPC' });
      fs.closeSync(f);
      fs.unlinkSync('/tmp/bound');
      assert.equal(fs.existsSync('/tmp/should-not-persist'), false);
      fs.writeFileSync('/tmp/should-not-persist', 'synthetic');
      assert.ok(Object.keys(require('node:os').networkInterfaces()).every(i => i === 'lo'));
      await Promise.all([['127.0.0.1', ${server.address().port}], ['192.0.2.1', 80], ['169.254.169.254', 80]].map(([host, port]) =>
        new Promise((resolve, reject) => {
          const socket = net.connect({ host, port });
          socket.on('error', resolve);
          socket.on('connect', () => { socket.destroy(); reject(new Error('network escaped')); });
          socket.setTimeout(1000, () => { socket.destroy(); reject(new Error('network denial ambiguous')); });
        }),
      ));
      // A detached, silent descendant must not survive cancellation or wall expiry.
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
      process.stdout.write('ready\\n');
      setInterval(() => {}, 1000);
    })().catch(error => { console.error(error); process.exit(1); });`;
  for (const expire of [false, true]) {
    const job = startBubblewrap(runtime, ['-e', probe], {
      diagnostic: true,
      seconds: expire ? 4 : 45,
    });
    try {
      await waitForReady(job);
      const path = cgroup(job);
      assert.equal(read(path, 'memory.max'), '1073741824');
      assert.equal(read(path, 'memory.swap.max'), '0');
      assert.equal(read(path, 'pids.max'), '256');
      const [quota, period] = read(path, 'cpu.max').split(' ').map(Number);
      assert.equal(quota / period, 2);
      assert.equal(property(job, 'RuntimeMaxUSec'), expire ? '4s' : '45s');
      if (expire) {
        // Assert expiry removes descendants without sending any stop/kill from the host.
        await Promise.race([
          job.closed,
          new Promise((_, reject) => {
            const timer = setTimeout(() => reject(new Error('Sandbox outlived its scope')), 10_000);
            timer.unref();
          }),
        ]);
        for (let i = 0; i < 25 && property(job, 'ActiveState') !== 'inactive'; i++)
          await new Promise(resolve => setTimeout(resolve, 80));
        assert.equal(property(job, 'ActiveState'), 'inactive');
      } else await job.cleanup();
      assertGone(path);
    } finally {
      await job.cleanup();
    }
  }
  assert.equal(connections, 0, 'synthetic host loopback was reachable');

  // Same production launcher, controller and PNG validation; only the prepared data and
  // canvas are synthetic here. This is NOT the built app board or an inspection test.
  const expectedWidgets = Array.from({ length: 12 }, (_, i) => ({
    id: `w${i + 1}`,
    definitionHash: 'c'.repeat(64),
  }));
  const scope = {
    userId: 'u',
    taskId: 't',
    boardId: 'b',
    boardRevision: 1,
    analysisRevisions: { a: 1 },
  };
  const port = createVerifierPort({
    enabled: true,
    launcher: createBubblewrapLauncher({ runtime }),
    authorize: async () => true,
    prepare: async (_, widgets) =>
      widgets.map(w => ({
        ...w,
        executionId: `exec-${w.id}`,
        title: 'Synthetic pageviews',
        columns: [{ key: 'value', label: 'Pageviews' }],
        rows: [{ value: 42 }],
      })),
  });
  const result = await port.render({ scope, expectedWidgets });
  assert.equal(result.receipt.status, 'rendered_not_inspected');
  assert.deepEqual(new Set(result.receipt.views.map(v => v.viewport.width)), new Set([1440, 390]));
  assert.ok(result.receipt.views.every(v => v.widgets.length === 12));
  const images = await port.fetch(result.artifactId, scope);
  assert.equal(images.length, result.receipt.views.length);
  assert.ok(images.every(image => image.mime === 'image/png'));
  port.cleanup(scope);
  console.log(
    'Bubblewrap proof passed: host isolation, effective bounds, cancel/expiry cleanup, 12-widget synthetic PNG protocol (not inspected).',
  );
} finally {
  sleeper.kill();
  server.close();
  delete process.env.UMAMI_WORKER_CANARY;
  rmSync(scratch, { recursive: true, force: true });
}
