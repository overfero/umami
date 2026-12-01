// Linux-only, host-side plumbing. Only the fixed worker command in launcher.mjs is branded
// for application dispatch. The host proof can use the same sandbox with its own probe code.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BWRAP = '/usr/bin/bwrap';
const SETPRIV = '/usr/bin/setpriv';
const SYSTEMD_RUN = '/usr/bin/systemd-run';
const SYSTEMCTL = '/usr/bin/systemctl';
const HOST_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
export const RUNTIME_MARKER = 'umami-verifier-bubblewrap-v1\n';
export const WORKER = '/verifier/scripts/ai/verifier/container-worker.mjs';

function unavailable() {
  return new Error('bubblewrap_unavailable');
}

export function assertBubblewrapHost() {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid())
    throw unavailable();
  for (const path of [BWRAP, SETPRIV]) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.uid !== 0 || stat.mode & 0o6022 || !(stat.mode & 0o001))
      throw unavailable();
  }
}

export function namespacePreflight() {
  assertBubblewrapHost();
  // Only the trusted system `true`, no runtime, systemd, app, DB or browser required.
  return spawnSync(
    SETPRIV,
    [
      '--no-new-privs',
      '--',
      BWRAP,
      ...namespaceArgs,
      '--ro-bind',
      '/usr/bin/true',
      '/true',
      '--ro-bind',
      '/lib64/ld-linux-x86-64.so.2',
      '/lib64/ld-linux-x86-64.so.2',
      '--ro-bind',
      '/lib/x86_64-linux-gnu/libc.so.6',
      '/lib/x86_64-linux-gnu/libc.so.6',
      '--remount-ro',
      '/',
      '--',
      '/true',
    ],
    {
      env: HOST_ENV,
      cwd: '/',
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
}

const namespaceArgs = [
  '--clearenv',
  '--die-with-parent',
  '--new-session',
  '--unshare-user',
  '--unshare-pid',
  '--unshare-net',
  '--unshare-ipc',
  '--unshare-uts',
  '--unshare-cgroup',
  '--disable-userns',
  '--cap-drop',
  'ALL',
  '--uid',
  '10001',
  '--gid',
  '10001',
];

export function validateBubblewrapRuntime(runtime) {
  try {
    assertBubblewrapHost();
    return validateStagedRuntime(runtime);
  } catch {
    throw unavailable();
  }
}

export function validateStagedRuntime(runtime, { nativeManaged = false } = {}) {
  try {
    // Require an operator-controlled canonical directory, not the app root or a mutable symlink.
    if (
      !/^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(runtime ?? '') ||
      realpathSync(runtime) !== runtime
    )
      throw unavailable();
    for (let parent = dirname(runtime); ; parent = dirname(parent)) {
      const stat = lstatSync(parent);
      const stickyRoot = stat.uid === 0 && stat.mode & 0o1000;
      if (
        !stat.isDirectory() ||
        ![0, process.getuid()].includes(stat.uid) ||
        (stat.mode & 0o022 && !stickyRoot)
      )
        throw unavailable();
      if (parent === '/') break;
    }
    const inspect = path => {
      const stat = lstatSync(path);
      if (![0, process.getuid()].includes(stat.uid) || stat.mode & 0o6022) throw unavailable();
      if (stat.isDirectory()) {
        for (const name of readdirSync(path)) inspect(join(path, name));
      } else if (!stat.isFile() || stat.nlink !== 1) throw unavailable();
    };
    if (!lstatSync(runtime).isDirectory()) throw unavailable();
    inspect(runtime);
    if (readFileSync(join(runtime, 'READY'), 'utf8') !== RUNTIME_MARKER) throw unavailable();
    for (const path of [
      ...(nativeManaged ? [] : ['guard.mjs', 'seccomp.bpf']),
      'root/bin/node',
      'root/node_modules/playwright-core/package.json',
      'root/src/lib/analyst-verifier/worker.mjs',
      'root/src/lib/analyst-verifier/images.mjs',
      'root/lib/ld-linux-x86-64.so.2',
      'root/etc/fonts/fonts.conf',
      'root/etc/empty',
      `root${WORKER.slice('/verifier'.length)}`,
    ]) {
      if (!lstatSync(join(runtime, path)).isFile()) throw unavailable();
    }
    return runtime;
  } catch {
    throw unavailable();
  }
}

function userScopePath(unit, uid = process.getuid()) {
  return `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}`;
}

function emptyScope(unit) {
  try {
    const events = readFileSync(`/sys/fs/cgroup${userScopePath(unit)}/cgroup.events`, 'utf8');
    return /^populated 0$/m.test(events);
  } catch (error) {
    return error.code === 'ENOENT';
  }
}

function managerEnv() {
  const uid = process.getuid();
  const dir = `/run/user/${uid}`;
  try {
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.uid !== uid ||
      stat.mode & 0o077 ||
      !lstatSync(`${dir}/bus`).isSocket() ||
      statfsSync('/sys/fs/cgroup').type !== 0x63677270
    )
      throw unavailable();
  } catch {
    throw unavailable();
  }
  return { ...HOST_ENV, XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${dir}/bus` };
}

// Start only via a transient unprivileged user scope; the staged guard checks the kernel's
// effective cgroup settings before it executes bwrap. No inherited credentials, TTY, or sockets.
export function startBubblewrap(runtime, command, { diagnostic = false, seconds = 45 } = {}) {
  const env = managerEnv();
  const unit = `umami-verifier-${randomUUID()}.scope`;
  const proc = spawn(
    SYSTEMD_RUN,
    [
      '--user',
      '--scope',
      '--collect',
      '--quiet',
      '--slice=app.slice',
      '--expand-environment=no',
      `--unit=${unit}`,
      '-p',
      'TasksMax=256',
      '-p',
      'MemoryMax=1G',
      '-p',
      'MemorySwapMax=0',
      '-p',
      'CPUQuota=200%',
      '-p',
      `RuntimeMaxSec=${seconds}s`,
      '-p',
      'KillMode=control-group',
      '-p',
      'TimeoutStopSec=1s',
      '--',
      SETPRIV,
      '--no-new-privs',
      '--',
      '/usr/bin/prlimit',
      '--core=0:0',
      '--nofile=4096:4096',
      '--',
      join(runtime, 'root/bin/node'),
      join(runtime, 'guard.mjs'),
      unit,
      BWRAP,
      ...namespaceArgs,
      '--hostname',
      'verifier',
      '--seccomp',
      '3',
      '--ro-bind',
      join(runtime, 'root'),
      '/verifier',
      '--symlink',
      'verifier/lib',
      '/lib64',
      '--symlink',
      'verifier/etc',
      '/etc',
      '--proc',
      '/proc',
      '--ro-bind',
      join(runtime, 'root/etc/empty'),
      '/proc/cmdline',
      '--remount-ro',
      '/proc',
      '--dev',
      '/dev',
      '--size',
      '134217728',
      '--perms',
      '1777',
      '--tmpfs',
      '/dev/shm',
      '--remount-ro',
      '/dev',
      '--size',
      '134217728',
      '--perms',
      '1777',
      '--tmpfs',
      '/tmp',
      '--remount-ro',
      '/',
      '--chdir',
      '/verifier',
      '--setenv',
      'HOME',
      '/tmp',
      '--setenv',
      'TMPDIR',
      '/tmp',
      '--setenv',
      'XDG_CACHE_HOME',
      '/tmp',
      '--setenv',
      'PATH',
      '/verifier/bin',
      '--setenv',
      'LANG',
      'C.UTF-8',
      '--setenv',
      'LD_LIBRARY_PATH',
      '/verifier/lib',
      '--setenv',
      'PLAYWRIGHT_BROWSERS_PATH',
      '/verifier/browsers',
      '--setenv',
      'PLAYWRIGHT_SKIP_VALIDATE_HOST_REQUIREMENTS',
      '1',
      '--',
      '/verifier/bin/node',
      ...command,
    ],
    { cwd: '/', env, stdio: ['pipe', 'pipe', diagnostic ? 'inherit' : 'ignore'], shell: false },
  );

  const closed = new Promise(resolve =>
    proc.once('close', (code, signal) => resolve({ code, signal })),
  );
  // The scope runner execs the guard in the same process after scope registration. First fence
  // that PID so it cannot exec a late sandbox, then stop the entire uniquely named scope.
  const control = (args, output = false) =>
    new Promise(resolve => {
      const child = spawn(SYSTEMCTL, ['--user', ...args], {
        cwd: '/',
        env,
        stdio: ['ignore', output ? 'pipe' : 'ignore', 'ignore'],
        timeout: 2500,
        killSignal: 'SIGKILL',
      });
      let value = '';
      child.stdout?.setEncoding('utf8').on('data', chunk => {
        value += chunk;
        if (value.length > 4096) child.kill('SIGKILL');
      });
      child.once('error', () => resolve(null));
      child.once('close', code => resolve(code === 0 ? value.trim() : null));
    });
  let cleanup;
  return {
    proc,
    unit,
    closed,
    cleanup({ graceful = false } = {}) {
      cleanup ??= (async () => {
        const settled = async ms => {
          let timer;
          try {
            return await Promise.race([
              closed,
              new Promise(resolve => {
                timer = setTimeout(resolve, ms);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        if (graceful) await settled(1500);
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
        const stopped = await control(['stop', unit]);
        const closedResult = await settled(2000);
        if (!closedResult) throw new Error('worker_cleanup_failed');
        // A pending registration cannot exec after the runner died. An already-exited
        // --collect scope may be gone; a manager failure is not proof of absence.
        const state = await control(
          ['show', '--property=LoadState', '--property=ActiveState', unit],
          true,
        );
        const properties = new Set(state?.split('\n'));
        if (
          !emptyScope(unit) ||
          !properties.has('ActiveState=inactive') ||
          !(
            properties.has('LoadState=not-found') ||
            (stopped !== null && properties.has('LoadState=loaded'))
          )
        )
          throw new Error('worker_cleanup_failed');
        if (graceful && closedResult.code !== 0) throw new Error('worker_failed');
      })();
      return cleanup;
    },
  };
}
