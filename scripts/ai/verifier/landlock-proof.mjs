// Explicit supported-host qualification. Uses only disposable canaries and stdio; no app, DB or provider.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import {
  createLandlockLauncher,
  createNativeManagedLauncher,
  createPlatformLandlockLauncher,
} from '../../../src/lib/analyst-verifier/launcher.mjs';
import {
  startLandlock,
  startNativeManaged,
  startPlatformLandlock,
  validateLandlockCgroup,
  validateLandlockRuntime,
} from '../../../src/lib/analyst-verifier/landlock.mjs';
import { validateNativeManagedRuntime } from '../../../src/lib/analyst-verifier/native-managed.mjs';
import { createVerifierPort } from '../../../src/lib/analyst-verifier/port.mjs';

const nativeDirect = process.argv[3] === '--native-direct';
const nativeManaged = process.argv[3] === '--native-managed';
const platformManaged = nativeDirect || nativeManaged || process.argv[3] === '--platform-managed';
const stage = nativeDirect
  ? validateNativeManagedRuntime(process.argv[2])
  : validateLandlockRuntime(process.argv[2], { platformManaged, nativeManaged });
const startManaged = nativeManaged ? startNativeManaged : startPlatformLandlock;
const cgroup = platformManaged
  ? null
  : validateLandlockCgroup(process.argv[3] ?? process.env.UMAMI_LANDLOCK_CGROUP);
const scratch = mkdtempSync('/tmp/umami-landlock-proof-');
const canary = join(scratch, 'synthetic-secret');
writeFileSync(canary, 'synthetic file canary');
const server = createServer(socket => {
  connections++;
  socket.destroy();
});
let connections = 0;
process.env.UMAMI_LANDLOCK_CANARY = 'synthetic env canary';
server.listen(0, '127.0.0.1');

async function ready(job) {
  let value = '';
  const controller = new AbortController();
  const result = new Promise((resolve, reject) => {
    controller.signal.addEventListener(
      'abort',
      () => reject(new Error('Sandbox readiness timeout')),
      { once: true },
    );
    job.proc.stdout.setEncoding('utf8').on('data', chunk => {
      value += chunk;
      const match = /^ready (\d+) (\d+)\n$/.exec(value);
      if (match) resolve(match.slice(1).map(Number));
      else if (value.length > 64) reject(new Error('Invalid canary response'));
    });
    job.proc.once('error', reject);
    void job.closed.then(({ code }) =>
      reject(new Error(`Sandbox exited before readiness (${code})`)),
    );
  });
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    return await result;
  } finally {
    clearTimeout(timer);
  }
}

try {
  await once(server, 'listening');
  if (!nativeDirect) {
    for (const expire of [false, true]) {
      const code = `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const net = require('node:net');
      const {spawn} = require('node:child_process');
      (async () => {
        assert.equal(process.env.UMAMI_LANDLOCK_CANARY, undefined);
        if (!${nativeManaged}) {
        for (const p of ${JSON.stringify([canary, `/proc/${process.pid}/environ`, `/proc/${process.pid}/mem`, '/etc/shadow', '/proc/self/root/etc/passwd'])})
          assert.throws(() => fs.readFileSync(p));
        assert.ok(fs.readdirSync('/proc/self/fd').length >= 3);
        assert.throws(() => fs.writeFileSync('./attempt', 'x'), {code:'EACCES'});
        assert.throws(() => process.kill(${process.pid}, 0), {code:'EPERM'});
        }
        // The guard must not leak any of its open cgroup controls to the child.
        const inherited = fs.readdirSync('/proc/self/fd').map(fd => {
          try { return fs.readlinkSync('/proc/self/fd/' + fd); } catch { return ''; }
        });
        assert.equal(inherited.some(path => path.includes('/sys/fs/cgroup')), false);
        const f = process.env.TMPDIR + '/canary';
        assert.equal(fs.existsSync(f), false);
        fs.writeFileSync(f, 'scratch works');
        assert.equal(fs.readFileSync(f,'utf8'), 'scratch works');
        assert.throws(() => fs.truncateSync(f, 64*1024*1024+1), {code:'EFBIG'});
        if (!${nativeManaged}) await new Promise((resolve,reject) => {
          const socket = net.connect({host:'127.0.0.1',port:${server.address().port}});
          socket.on('error', err => err.code === 'EPERM' ? resolve() : reject(err));
          socket.on('connect', () => {socket.destroy();reject(new Error('loopback escaped'));});
          socket.setTimeout(800, () => {socket.destroy();reject(new Error('network denial ambiguous'));});
        });
        const child = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});
        await new Promise((resolve,reject)=>{child.once('spawn',resolve); child.once('error',reject);});
        child.unref();
        process.stdout.write('ready '+process.pid+' '+child.pid+'\\n');
        setInterval(()=>{},1000);
      })().catch(()=>process.exit(1));`;
      const options = { seconds: expire ? 5 : 45 };
      const job = platformManaged
        ? startManaged(stage, ['-e', code], options)
        : startLandlock(stage, cgroup, ['-e', code], options);
      try {
        const pids = await ready(job);
        const read = file => readFileSync(join(job.group, file), 'utf8').trim();
        if (platformManaged) assert.equal(job.group, null);
        else {
          assert.equal(read('memory.max'), '1073741824');
          assert.equal(read('memory.swap.max'), '0');
          assert.equal(read('pids.max'), '256');
          assert.equal(read('cpu.max'), '200000 100000');
          assert.ok(pids.every(pid => read('cgroup.procs').split('\n').includes(String(pid))));
        }
        if (expire) {
          let timer;
          try {
            const result = await Promise.race([
              job.closed,
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Deadline did not kill sandbox')), 9000);
              }),
            ]);
            assert.equal(result.code, 124);
          } finally {
            clearTimeout(timer);
          }
          if (!platformManaged) assert.match(read('cgroup.events'), /^populated 0$/m);
        }
        await job.cleanup();
        for (const pid of pids) assert.throws(() => lstatSync(`/proc/${pid}`), { code: 'ENOENT' });
        for (const path of [job.group, job.scratch].filter(Boolean))
          assert.throws(() => lstatSync(path), { code: 'ENOENT' });
      } finally {
        await job.cleanup();
      }
    }
    if (platformManaged) {
      // This worker never forks. Killing its guard interrupts the cleanup proof, even
      // though the worker itself exits via parent-death SIGKILL. Do not claim success.
      const job = startManaged(
        stage,
        ['-e', "process.stdout.write('running\\n'); setInterval(()=>{},1000)"],
        { seconds: 8 },
      );
      try {
        const [data] = await once(job.proc.stdout, 'data', { signal: AbortSignal.timeout(5000) });
        assert.equal(data.toString(), 'running\n');
        job.proc.kill('SIGKILL');
        assert.equal((await job.closed).signal, 'SIGKILL');
        await assert.rejects(job.cleanup(), { message: 'worker_cleanup_failed' });
        assert.ok(lstatSync(job.scratch).isDirectory());
      } finally {
        // Only this no-fork synthetic worker, after the guard and stdio have closed.
        await job.cleanup().catch(() => undefined);
        if (job.proc.signalCode === 'SIGKILL')
          rmSync(job.scratch, { force: true, recursive: true });
      }
    }
    assert.equal(connections, 0);
    console.log(
      nativeManaged
        ? 'Native process canaries passed: clean environment, scratch, cancellation, expiry and guard loss. No additional OS file/network isolation.'
        : `Landlock canaries passed: read/write restrictions, denied signal/loopback, detached-child cancellation and expiry. ${platformManaged ? 'No per-render cgroup quotas.' : 'Verified per-render cgroup limits.'} PIDs remain visible.`,
    );
  }
  const scope = {
    userId: 'u',
    taskId: 't',
    boardId: 'b',
    boardRevision: 1,
    analysisRevisions: { a: 1 },
  };
  const expectedWidgets = Array.from({ length: 12 }, (_, i) => ({
    id: `w${i + 1}`,
    definitionHash: 'c'.repeat(64),
  }));
  const options = {
    enabled: true,
    launcher:
      nativeManaged || nativeDirect
        ? createNativeManagedLauncher({ runtime: stage })
        : platformManaged
          ? createPlatformLandlockLauncher({ runtime: stage })
          : createLandlockLauncher({ runtime: stage, cgroup }),
    authorize: async () => true,
    prepare: async (_, widgets) =>
      widgets.map(w => ({
        ...w,
        executionId: `exec-${w.id}`,
        title: 'Synthetic pageviews',
        columns: [{ key: 'value', label: 'Pageviews' }],
        rows: [{ value: 42 }],
      })),
  };
  if (nativeDirect) {
    // Browser render has completed and the worker is waiting on its last artifact read.
    // Withhold that authorization reply, then cancel; the worker must still close cleanly.
    const abort = new AbortController();
    let markInterrupted;
    const interruptedAtRead = new Promise(resolve => {
      markInterrupted = resolve;
    });
    let authorizations = 0;
    const interrupted = createVerifierPort({
      ...options,
      authorize: async () => {
        if (++authorizations === normalAuthorizationCount - 2) {
          markInterrupted();
          return new Promise(() => {});
        }
        return true;
      },
    });
    const checkCancellation = async () => {
      await assert.rejects(interrupted.render({ scope, expectedWidgets, signal: abort.signal }), {
        message: 'cancelled_or_timeout',
      });
      assert.equal(abort.signal.aborted, true);
    };
    let normalAuthorizationCount = 0;
    const baseline = createVerifierPort({
      ...options,
      authorize: async () => {
        normalAuthorizationCount++;
        return true;
      },
    });
    await baseline.render({ scope, expectedWidgets });
    baseline.cleanup(scope);
    const cancelled = checkCancellation();
    const peerScope = { ...scope, userId: 'peer' };
    let markPeer;
    const peerStarted = new Promise(resolve => {
      markPeer = resolve;
    });
    let releasePeer;
    const peerCanFinish = new Promise(resolve => {
      releasePeer = resolve;
    });
    let peerAuthorizations = 0;
    const peer = createVerifierPort({
      ...options,
      authorize: async () => {
        if (++peerAuthorizations === normalAuthorizationCount - 2) {
          markPeer();
          await peerCanFinish;
        }
        return true;
      },
    });
    const completedPeer = peer.render({ scope: peerScope, expectedWidgets });
    // Attach rejection handlers immediately even if an assertion fails before the barriers.
    void completedPeer.catch(() => undefined);
    void cancelled.catch(() => undefined);
    const timer = setTimeout(() => abort.abort(), 15_000);
    try {
      await Promise.race([
        Promise.all([interruptedAtRead, peerStarted]),
        cancelled.then(() => {
          throw new Error('Native render did not reach both cancellation barriers');
        }),
      ]);
      abort.abort();
      await cancelled;
    } finally {
      clearTimeout(timer);
      abort.abort();
      releasePeer();
    }
    const peerResult = await completedPeer;
    assert.ok((await peer.fetch(peerResult.artifactId, peerScope)).length > 0);
    peer.cleanup(peerScope);
    console.log(
      'Native cancellation terminated only its own Chromium; the concurrent peer rendered.',
    );
  }
  const port = createVerifierPort(options);
  const result = await port.render({ scope, expectedWidgets });
  assert.equal(result.receipt.status, 'rendered_not_inspected');
  assert.deepEqual(new Set(result.receipt.views.map(v => v.viewport.width)), new Set([1440, 390]));
  assert.ok(result.receipt.views.every(v => v.widgets.length === 12));
  assert.equal((await port.fetch(result.artifactId, scope)).length, result.receipt.views.length);
  port.cleanup(scope);
  console.log(
    `${nativeManaged || nativeDirect ? 'Native managed' : 'Landlock'} proof passed: ${result.receipt.views.length} bounded PNGs across both viewports (synthetic canvas; not inspected).`,
  );
} finally {
  server.close();
  delete process.env.UMAMI_LANDLOCK_CANARY;
  rmSync(scratch, { force: true, recursive: true });
}
