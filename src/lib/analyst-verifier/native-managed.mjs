import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateStagedRuntime, WORKER } from './bubblewrap.mjs';

export function validateNativeManagedRuntime(runtime) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid())
    throw new Error('native_verifier_unavailable');
  return validateStagedRuntime(runtime, { nativeManaged: true });
}

// No external supervisor binary. A clean worker exit acknowledges that Playwright closed
// the browser it launched. Forced termination is NOT proof that descendants are gone.
export function startNativeWorker(stage) {
  const root = join(stage, 'root');
  const scratch = mkdtempSync(join(tmpdir(), 'umami-verifier-'));
  let proc;
  try {
    proc = spawn(join(root, 'bin/node'), [join(root, WORKER.slice('/verifier/'.length))], {
      cwd: root,
      env: {
        HOME: scratch,
        TMPDIR: scratch,
        XDG_CACHE_HOME: scratch,
        XDG_CONFIG_HOME: scratch,
        FONTCONFIG_FILE: join(root, 'etc/fonts/landlock.conf'),
        LD_LIBRARY_PATH: join(root, 'lib'),
        OPENSSL_CONF: join(root, 'etc/empty'),
        PLAYWRIGHT_BROWSERS_PATH: join(root, 'browsers'),
        PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS: '1',
        UMAMI_NATIVE_RENDER_WORKER: '1',
        LANG: 'C.UTF-8',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  proc.stderr.resume();
  const closed = new Promise(resolve => {
    proc.once('close', (code, signal) => resolve({ code, signal }));
  });
  const wait = async () => {
    const controller = new AbortController();
    try {
      return await Promise.race([closed, sleep(2000, null, { signal: controller.signal })]);
    } finally {
      controller.abort();
    }
  };
  return {
    proc,
    async cleanup({ graceful = false } = {}) {
      if (!graceful && proc.stdin.writable) proc.stdin.end('{"type":"cancel"}\n');
      const result = await wait();
      if (result?.code !== 0 || result.signal) {
        if (!result) proc.kill('SIGKILL');
        throw new Error('worker_cleanup_failed');
      }
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
