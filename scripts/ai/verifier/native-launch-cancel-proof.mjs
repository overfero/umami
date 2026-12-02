// Optional proof against a disposable, staged native runtime; never run against the app.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';

const root = resolve(process.argv[2], 'root');
const dir = mkdtempSync(join(tmpdir(), 'umami-launch-cancel-'));
try {
  const preload = join(dir, 'pause-chromium.cjs');
  writeFileSync(
    preload,
    `const cp = require('node:child_process');
const spawn = cp.spawn;
cp.spawn = function (file, args, options) {
  const child = spawn.call(this, file, args, options);
  if (options?.detached && args.includes('--remote-debugging-pipe') && child.pid) {
    if (process.env.PROOF_PAUSE_CHROMIUM === '1') child.kill('SIGSTOP');
    process.stderr.write('paused ' + child.pid + '\\n');
  }
  return child;
};`,
  );
  for (const duringLaunch of [false, true]) {
    const worker = spawn(
      join(root, 'bin/node'),
      ['--require', preload, join(root, 'scripts/ai/verifier/container-worker.mjs')],
      {
        env: {
          HOME: dir,
          TMPDIR: dir,
          LANG: 'C.UTF-8',
          PROOF_PAUSE_CHROMIUM: duringLaunch ? '1' : '0',
          UMAMI_NATIVE_RENDER_WORKER: '1',
          PLAYWRIGHT_BROWSERS_PATH: join(root, 'browsers'),
          LD_LIBRARY_PATH: join(root, 'lib'),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    const closed = once(worker, 'close');
    let pid;
    let output = '';
    worker.stdout.setEncoding('utf8').on('data', chunk => {
      output += chunk;
    });
    createInterface({ input: worker.stderr }).on('line', line => {
      const match = /^paused (\d+)$/.exec(line);
      if (match) {
        pid = Number(match[1]);
        if (duringLaunch) worker.stdin.write('{"type":"cancel"}\n');
      }
    });
    worker.stdin.write((duringLaunch ? '' : '{"type":"cancel"}\n') + '{"type":"job"}\n');
    try {
      const result = await Promise.race([closed, sleep(5000, null, { ref: false })]);
      assert.deepEqual(result, [0, null]);
      assert.deepEqual(JSON.parse(output), { type: 'failure', code: 'cancelled_or_timeout' });
      if (duringLaunch) {
        assert.ok(pid);
        assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
      } else assert.equal(pid, undefined, 'cancelled request must spawn zero browsers');
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) {
        if (pid) {
          try {
            process.kill(-pid, 'SIGKILL');
          } catch {}
        }
        worker.kill('SIGKILL');
        await closed;
      }
    }
    console.log(
      duringLaunch ? 'PASS launch interrupted and group absent' : 'PASS pre-spawn cancellation',
    );
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
