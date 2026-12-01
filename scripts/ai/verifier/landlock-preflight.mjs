import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateLandlockCgroup } from '../../../src/lib/analyst-verifier/landlock.mjs';

const dir = mkdtempSync('/tmp/umami-landlock-preflight-');
try {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !process.getuid())
    throw new Error('Requires unprivileged Linux x86-64');
  const guard = join(dir, 'guard');
  const source = fileURLToPath(new URL('./landlock-guard.c', import.meta.url));
  const nativeManaged = process.argv[2] === '--native-managed';
  const built = spawnSync(
    '/usr/bin/cc',
    [
      '-std=c17',
      '-Wall',
      '-Wextra',
      '-Werror',
      ...(nativeManaged ? ['-DUMAMI_NATIVE_ONLY'] : []),
      '-o',
      guard,
      source,
    ],
    {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      timeout: 30_000,
      stdio: 'inherit',
    },
  );
  if (built.status !== 0) throw new Error('Cannot compile native guard');
  const platformManaged = process.argv[2] === '--platform-managed';
  const smoke = spawnSync(
    guard,
    [
      nativeManaged
        ? '--preflight-native'
        : platformManaged
          ? '--preflight-platform'
          : '--preflight',
    ],
    {
      timeout: 3000,
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  if (smoke.signal)
    throw new Error(`Guard preflight terminated by ${smoke.signal}; check platform events`);
  if (smoke.error) throw new Error('Guard preflight could not start or exceeded its deadline');
  if (smoke.status !== 0)
    throw new Error('Guard preflight failed; check the operation and errno above');
  console.log('Worker process-control preflight passed; not a render or cleanup proof.');
  if (process.argv[2] !== undefined && !platformManaged && !nativeManaged) {
    try {
      validateLandlockCgroup(process.argv[2]);
    } catch {
      throw new Error('No usable delegated cpu/memory/pids cgroup subtree; no fallback');
    }
    console.log('Delegation layout check passed; run the complete worker proof next.');
  }
} catch (error) {
  console.error(`Landlock preflight failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
