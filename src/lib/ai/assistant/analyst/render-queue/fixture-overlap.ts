// Test barrier between real canvas transport / confirmed cleanup and queue settlement.
// Only the receipt- and database-gated offline fixture can enable it. No request input.
import { lstat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export async function fixtureOverlapBarrier(
  phase: 'canvas' | 'cleanup',
  jobId: string,
  signal: AbortSignal,
) {
  if (process.env.ANALYST_FIXTURE_OVERLAP !== '1') return;
  const { offlineFixtureRuntime, fixtureDatabaseVerified } = await import('../../runtime');
  if (
    !offlineFixtureRuntime(process.env, process.cwd(), Date.now(), { vision: true }) ||
    !(await fixtureDatabaseVerified()) ||
    !/^[a-f0-9-]{36}$/.test(jobId)
  )
    throw new Error('overlap_fixture_unavailable');
  const dir = join(process.cwd(), '.visual-overlap');
  // Only the two nominated jobs pause. Further work follows the normal path.
  const exists = async (name: string) => {
    try {
      return (await lstat(join(dir, name))).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  if (!(await exists(`${jobId}.hold`))) return;
  await writeFile(join(dir, `${jobId}.${phase}`), String(process.pid), { mode: 0o600 });
  const wait = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  while (!(await exists(`${jobId}.${phase}.release`))) await sleep(25, undefined, { signal: wait });
}
