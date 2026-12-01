// Trusted restricted-identity launcher: one disposable Docker container per render job.
// The container has NO network (--network none), runs as uid 10001 with every capability
// dropped, a read-only root, no-new-privileges, no host mounts and no env/secrets. Its only
// channel is stdio carrying the bounded JSON-lines job protocol (see dispatch.mjs); the canvas
// and capability exchange are answered by the host in-process, never by a network proxy.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { startBubblewrap, validateBubblewrapRuntime, WORKER } from './bubblewrap.mjs';
import {
  LANDLOCK_WORKER,
  startLandlock,
  startPlatformLandlock,
  validateLandlockCgroup,
  validateLandlockRuntime,
} from './landlock.mjs';
import { startNativeWorker, validateNativeManagedRuntime } from './native-managed.mjs';

export const VERIFIER_IMAGE = 'umami-analyst-verifier:local';
/** Never resolvable: the container has no network; requests to it are intercepted in-browser. */
export const VERIFIER_ORIGIN = 'http://verifier-canvas.internal';
const LINE_LIMIT = 16 * 1024 * 1024;

export function dockerArgs(name, image = VERIFIER_IMAGE) {
  if (image !== VERIFIER_IMAGE && !/^sha256:[a-f0-9]{64}$/.test(image))
    throw new Error('Invalid verifier image identity');
  return [
    'run',
    '-i',
    '--rm',
    '--name',
    name,
    '--network',
    'none',
    '--user',
    '10001:10001',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--memory',
    '1g',
    '--shm-size',
    '128m',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,size=128m',
    image,
    'node',
    'scripts/ai/verifier/container-worker.mjs',
  ];
}

const launchers = new WeakMap();
const fencedLaunchers = new WeakSet();
export const isFencedLauncher = launcher => fencedLaunchers.has(launcher);

function fencedCleanup(launcher, cleanup) {
  return async options => {
    try {
      await cleanup(options);
    } catch (error) {
      // Only the explicit worker-exit category means teardown was confirmed.
      if (error instanceof Error && error.message === 'worker_failed') throw error;
      fencedLaunchers.add(launcher);
      throw new Error('worker_cleanup_failed');
    }
  };
}
/** True only for launchers built here (the dispatcher's isolation precondition). */
export const isRestrictedLauncher = (launcher, kind = undefined) =>
  launchers.has(launcher) && (kind === undefined || launchers.get(launcher) === kind);

/** @param {{ spawn?: typeof nodeSpawn, image?: string }} [options]
 * Host-only immutable image injection; never a request/model tool argument.
 */
export function createDockerLauncher({ spawn = nodeSpawn, image = VERIFIER_IMAGE } = {}) {
  dockerArgs('validate', image);
  const launch = () => {
    if (isFencedLauncher(launcher)) throw new Error('worker_cleanup_failed');
    const name = `umami-verifier-${randomBytes(8).toString('hex')}`;
    const proc = spawn('docker', dockerArgs(name, image), {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      shell: false,
    });
    const child = new EventEmitter();
    let buffer = '';
    let exited = false;
    let cleanup;
    const closed = new Promise(resolve =>
      proc.once('close', code => {
        resolve(code);
        child.emit('close', code);
      }),
    );
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > LINE_LIMIT) return child.kill();
      while (buffer.includes('\n')) {
        const i = buffer.indexOf('\n');
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        try {
          if (line) child.emit('message', JSON.parse(line));
        } catch {
          child.kill();
        }
      }
    });
    proc.stdin.on('error', () => undefined);
    proc.on('error', error => child.emit('error', error));
    proc.on('exit', code => {
      exited = true;
      child.emit('exit', code);
    });
    child.send = message => {
      if (!exited) proc.stdin.write(`${JSON.stringify(message)}\n`);
    };
    // Await normal --rm exit on success. On abort/failure stop the local launcher first,
    // then prove the uniquely named container is gone before releasing durable admission.
    child.cleanup = fencedCleanup(launcher, ({ graceful = false } = {}) => {
      cleanup ??= (async () => {
        const within = async (work, ms) => {
          let timer;
          try {
            return await Promise.race([
              work,
              new Promise(resolve => {
                timer = setTimeout(() => resolve(null), ms);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        if (graceful && (await within(closed, 2000)) === 0) return;
        if (!exited) proc.kill('SIGKILL');
        if ((await within(closed, 2000)) === null && !exited)
          throw new Error('worker_cleanup_failed');
        // Docker may already have removed the container. Treat that as success only if a
        // successful daemon listing confirms absence; a disconnected daemon is not proof.
        const command = (args, output = false) => {
          const child = spawn('docker', args, {
            stdio: ['ignore', output ? 'pipe' : 'ignore', 'ignore'],
            shell: false,
            env: { PATH: process.env.PATH, HOME: process.env.HOME },
          });
          let stdout = '';
          child.stdout?.on('data', data => {
            stdout += data;
          });
          const result = new Promise(resolve => {
            child.once('error', () => resolve(null));
            child.once('close', code => resolve(code === 0 ? stdout.trim() : null));
          });
          return within(result, 3000).then(value => {
            if (value === null) child.kill('SIGKILL');
            return value;
          });
        };
        await command(['rm', '-f', name]);
        const remaining = await command(['ps', '-aq', '--filter', `name=^/${name}$`], true);
        if (remaining !== '') throw new Error('worker_cleanup_failed');
      })();
      return cleanup;
    });
    child.kill = () => {
      child.emit('error', new Error('invalid_worker_transport'));
      void child.cleanup().catch(() => undefined);
    };
    return child;
  };
  const launcher = Object.freeze({ launch, origin: VERIFIER_ORIGIN });
  launchers.set(launcher, 'docker');
  return launcher;
}

/** Trusted opt-in Linux runtime. The worker entrypoint and origin are never user-selectable. */
export function createBubblewrapLauncher({ runtime }) {
  const stage = validateBubblewrapRuntime(runtime);
  return nativeLauncher('bubblewrap', () => startBubblewrap(stage, [WORKER]));
}

/** @param {{ runtime?: string, cgroup?: string }} [options] */
export function createLandlockLauncher({ runtime, cgroup } = {}) {
  const stage = validateLandlockRuntime(runtime);
  const root = validateLandlockCgroup(cgroup);
  return nativeLauncher('landlock', () => startLandlock(stage, root, [LANDLOCK_WORKER]));
}

/** @param {{ runtime?: string }} [options] */
export function createPlatformLandlockLauncher({ runtime } = {}) {
  const stage = validateLandlockRuntime(runtime, { platformManaged: true });
  return nativeLauncher('landlock-platform', () => startPlatformLandlock(stage, [LANDLOCK_WORKER]));
}

/** Explicit platform-only mode, with no additional OS file or network isolation. */
export function createNativeManagedLauncher({ runtime }) {
  const stage = validateNativeManagedRuntime(runtime);
  return nativeLauncher('native-managed', () => startNativeWorker(stage));
}

function nativeLauncher(kind, start) {
  const launcher = Object.freeze({
    origin: VERIFIER_ORIGIN,
    launch() {
      if (isFencedLauncher(launcher)) throw new Error('worker_cleanup_failed');
      const job = start();
      const { proc } = job;
      const cleanup = fencedCleanup(launcher, options => job.cleanup(options));
      const child = new EventEmitter();
      let fragments = [];
      let bytes = 0;
      let failed = false;
      const fail = () => {
        if (failed) return;
        failed = true;
        fragments = [];
        child.emit('error', new Error('invalid_worker_transport'));
        void cleanup().catch(() => undefined);
      };
      proc.stdout.on('data', chunk => {
        if (failed) return;
        for (let start = 0; start < chunk.length; ) {
          const newline = chunk.indexOf(10, start);
          const end = newline === -1 ? chunk.length : newline;
          bytes += end - start;
          if (bytes > LINE_LIMIT) return fail();
          if (end > start) fragments.push(chunk.subarray(start, end));
          if (newline === -1) return;
          try {
            if (bytes)
              child.emit('message', JSON.parse(Buffer.concat(fragments, bytes).toString()));
          } catch {
            return fail();
          }
          fragments = [];
          bytes = 0;
          start = end + 1;
        }
      });
      proc.stdin.on('error', fail);
      proc.on('error', fail);
      proc.on('close', code => {
        if (bytes) fail(); // A partial final frame is not a valid clean exit.
        child.emit('close', code);
      });
      return Object.assign(child, {
        cleanup,
        send(message) {
          if (!failed && proc.stdin.writable) proc.stdin.write(`${JSON.stringify(message)}\n`);
        },
      });
    },
  });
  launchers.set(launcher, kind);
  return launcher;
}
