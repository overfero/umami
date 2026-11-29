// This trusted program runs OUTSIDE the sandbox, already in its transient user scope. It
// refuses missing/ignored limits (including controllers systemd could not delegate).
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

try {
  const [unit, bwrap, ...args] = process.argv.slice(2);
  if (!/^umami-verifier-[0-9a-f-]{36}\.scope$/.test(unit) || bwrap !== '/usr/bin/bwrap')
    throw new Error();
  const uid = process.getuid();
  const cgroup = `/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/${unit}`;
  if (readFileSync('/proc/self/cgroup', 'utf8').trim() !== `0::${cgroup}`) throw new Error();
  const root = `/sys/fs/cgroup${cgroup}`;
  const read = file => readFileSync(join(root, file), 'utf8').trim();
  const [quota, period, extra] = read('cpu.max').split(' ');
  const capped = (value, max) => /^\d+$/.test(value) && Number(value) <= max;
  if (
    !capped(read('pids.max'), 256) ||
    !capped(read('memory.max'), 1024 ** 3) ||
    read('memory.swap.max') !== '0' ||
    extra !== undefined ||
    !/^\d+$/.test(period ?? '') ||
    !capped(quota, 2 * Number(period)) ||
    !/^NoNewPrivs:\s+1$/m.test(readFileSync('/proc/self/status', 'utf8'))
  )
    throw new Error();

  // exec, not spawn: cleanup may kill this PID at any point, including before setup completes.
  // The shell does no interpolation of configuration or worker args. It only opens the filter
  // FD, then execs the fixed bwrap binary. bwrap consumes the FD before launching the worker.
  process.execve(
    '/bin/sh',
    [
      '/bin/sh',
      '-c',
      'filter=$1; shift; exec "$@" 3< "$filter"',
      'sh',
      join(dirname(process.argv[1]), 'seccomp.bpf'),
      bwrap,
      ...args,
    ],
    { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
  );
} catch {
  console.error('Bubblewrap guard: effective cgroup limits or no-new-privileges unavailable');
  process.exit(1);
}
