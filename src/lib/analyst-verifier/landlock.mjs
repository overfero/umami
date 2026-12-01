// Same-PID-namespace backend. The native guard confines the worker and watches a dedicated
// cgroup; the trusted app independently verifies that the group is empty before releasing a slot.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateStagedRuntime } from './bubblewrap.mjs';

const CGROUP_FS = 0x63677270;
const TMPFS = 0x01021994;
const SAFE_PATH = /^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.@-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.@-]*$/;
const HOST_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
const LIMITS = {
  'memory.max': '1073741824',
  'memory.swap.max': '0',
  'pids.max': '256',
  'cpu.max': '200000 100000',
};
export const LANDLOCK_WORKER = 'scripts/ai/verifier/container-worker.mjs';

function unavailable() {
  return new Error('landlock_unavailable');
}

export function validateLandlockRuntime(
  runtime,
  { platformManaged = false, nativeManaged = false } = {},
) {
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid())
      throw unavailable();
    const stage = validateStagedRuntime(runtime, { nativeManaged });
    const path = join(stage, 'landlock-guard');
    const stat = lstatSync(path);
    if (!stat.isFile() || !(stat.mode & 0o100)) throw unavailable();
    if (statfsSync('/dev/shm').type !== TMPFS) throw unavailable();
    const check = spawnSync(
      path,
      [
        nativeManaged
          ? '--preflight-native'
          : platformManaged
            ? '--preflight-platform'
            : '--preflight',
      ],
      {
        cwd: '/',
        env: HOST_ENV,
        stdio: 'ignore',
        timeout: 3000,
      },
    );
    if (check.status !== 0) throw unavailable();
    return stage;
  } catch {
    throw unavailable();
  }
}

export function validateLandlockCgroup(root) {
  try {
    if (
      !SAFE_PATH.test(root ?? '') ||
      !root.startsWith('/sys/fs/cgroup/') ||
      realpathSync(root) !== root ||
      statfsSync(root).type !== CGROUP_FS ||
      lstatSync(root).uid !== process.getuid()
    )
      throw unavailable();
    const ctl = readFileSync(join(root, 'cgroup.subtree_control'), 'utf8').trim().split(/\s+/);
    if (!['cpu', 'memory', 'pids'].every(name => ctl.includes(name))) throw unavailable();
    const own = readFileSync('/proc/self/cgroup', 'utf8').trim();
    if (!own.startsWith(`0::${root.slice('/sys/fs/cgroup'.length)}/`)) throw unavailable();
    accessSync(root, constants.W_OK | constants.X_OK);
    accessSync(join(root, 'cgroup.procs'), constants.W_OK);
    return root;
  } catch {
    throw unavailable();
  }
}

function field(group, name) {
  return readFileSync(join(group, name), 'utf8').trim();
}
function prepareGroup(root) {
  const group = join(root, `umami-verifier-${randomUUID()}`);
  mkdirSync(group, { mode: 0o700 });
  try {
    for (const [key, value] of Object.entries(LIMITS)) {
      writeFileSync(join(group, key), value);
      if (field(group, key) !== value) throw unavailable();
    }
    for (const file of ['cgroup.kill', 'cgroup.procs'])
      accessSync(join(group, file), constants.W_OK);
    return group;
  } catch (error) {
    rmdirSync(group);
    throw error;
  }
}

// `command` is only for the standalone host proof. The application launcher supplies the fixed
// worker path; never expose this helper or a cgroup path through a request/model input.
export function startLandlock(stage, cgroupRoot, command, { seconds = 45 } = {}) {
  return start(stage, prepareGroup(cgroupRoot), command, seconds);
}

export function startPlatformLandlock(stage, command, { seconds = 45 } = {}) {
  return start(stage, null, command, seconds);
}

export function startNativeManaged(stage, command, { seconds = 45 } = {}) {
  return start(stage, null, command, seconds, '--native-managed');
}

function start(stage, group, command, seconds, mode = '--platform-managed') {
  let scratch;
  let proc;
  try {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 45) throw unavailable();
    scratch = mkdtempSync('/dev/shm/umami-verifier-');
    chmodSync(scratch, 0o700);
    proc = spawn(
      join(stage, 'landlock-guard'),
      [
        String(process.pid),
        group ?? mode,
        scratch,
        join(stage, 'root'),
        String(seconds),
        ...command,
      ],
      { cwd: '/', env: HOST_ENV, stdio: ['pipe', 'pipe', 'pipe'], shell: false },
    );
  } catch (error) {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    if (group) rmdirSync(group);
    throw error;
  }
  let result;
  const closed = new Promise(resolve =>
    proc.once('close', (code, signal) => {
      result = { code, signal };
      resolve(result);
    }),
  );
  // Always drain this side channel without exposing worker output to app logs.
  proc.stderr.resume();
  const wait = async ms => {
    const deadline = performance.now() + ms;
    while (!result && performance.now() < deadline) await sleep(20);
    return result;
  };
  let cleanup;
  return {
    proc,
    closed,
    group,
    scratch,
    cleanup({ graceful = false } = {}) {
      cleanup ??= (async () => {
        try {
          if (graceful) await wait(1500);
          if (!result) proc.kill('SIGTERM');
          if (!group) {
            // The guard alone can prove adoption/reaping on this platform. Never kill it
            // to force success or trust a signal, timeout or unexpected exit as confirmation.
            const exit = await wait(3000);
            if (!exit || ![0, 124, 125].includes(exit.code)) throw new Error();
          } else {
            // The guard reaps children and kills the cgroup even if the app disappears.
            // Also fence processes independently after the guard cannot admit new tasks.
            if (!(await wait(2200))) {
              proc.kill('SIGKILL');
              writeFileSync(join(group, 'cgroup.kill'), '1'); // unblock close if a worker kept stdio open
              if (!(await wait(1000))) throw new Error();
            }
            // Repeat after the trusted guard has closed to fence a race with initial admission.
            writeFileSync(join(group, 'cgroup.kill'), '1');
            const deadline = performance.now() + 2000;
            while (!/^populated 0$/m.test(field(group, 'cgroup.events'))) {
              if (performance.now() >= deadline) throw new Error();
              await sleep(20);
            }
            rmdirSync(group);
          }
          rmSync(scratch, { recursive: true, force: true });
        } catch {
          throw new Error('worker_cleanup_failed');
        }
        if (graceful && result.code !== 0) throw new Error('worker_failed');
      })();
      return cleanup;
    },
  };
}
