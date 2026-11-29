import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { isAnalystRenderQueueEnabled, isAnalystVerifierEnabled } from '@/lib/analyst/flags';
import { restrictedVerifier, verifierLauncher } from '../deps';
import { currentRenderTarget } from './authority';
import {
  claimRender,
  finishRender,
  ownsLease,
  remainingRenderLeaseMs,
  type RenderLease,
} from './store';

export async function runQueuedRender(job: RenderLease, shutdown: AbortSignal) {
  if (shutdown.aborted) return;
  const started = performance.now();
  const leaseMs = (await remainingRenderLeaseMs(job)) - (performance.now() - started);
  // Leave room for the container's independent 45s lifetime even if Docker cleanup fails.
  // Subtract time spent reading the DB conservatively; replica wall clocks need not agree.
  const remaining = Math.floor(Math.min(90_000, leaseMs - 50_000));
  if (remaining <= 0 || shutdown.aborted) return;
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(remaining)]);
  const scope = {
    userId: job.userId,
    taskId: job.taskId,
    boardId: job.boardId,
    boardRevision: job.boardRevision,
    analysisRevisions: job.analysisRevisions,
  };
  const check = async () =>
    !signal.aborted &&
    isAnalystRenderQueueEnabled() &&
    isAnalystVerifierEnabled() &&
    (await ownsLease(job)) &&
    (await currentRenderTarget(job, signal)) &&
    !signal.aborted &&
    (await ownsLease(job));
  // A built page loads assets concurrently. Coalesce only checks already in flight for this
  // exact job; never cache a successful authorization across requests.
  let checking: Promise<boolean> | undefined;
  const authorized = () => {
    checking ??= check().finally(() => {
      checking = undefined;
    });
    return checking;
  };
  if (!(await authorized())) {
    if (!signal.aborted) await finishRender(job, { status: 'stale' });
    return;
  }
  const port = restrictedVerifier(authorized, true);
  if (!port) throw new Error('verifier_unavailable');
  let artifactId: string | undefined;
  let result: Parameters<typeof finishRender>[1];
  try {
    const rendered = await port.render({
      scope,
      expectedWidgets: job.expectedWidgets.map(w => ({ ...w, executionId: '' })),
      signal,
    });
    artifactId = rendered.artifactId;
    const images = await port.fetch(artifactId, scope);
    if (images.some(image => image.mime !== 'image/png'))
      throw new Error('invalid_render_evidence');
    const evidence = {
      receipt: rendered.receipt,
      lengths: images.map(image => image.bytes.length),
    };
    const pixels = Buffer.concat(images.map(image => image.bytes));
    result = { status: 'screenshot-ready', evidence, pixels };
  } catch (error) {
    // An unconfirmed cleanup retains the slot for lease recovery. Normal renderer failures
    // (including cancellation) return here only after restricted launcher cleanup completes.
    if (error instanceof Error && error.message === 'worker_cleanup_failed') throw error;
    result = { status: 'failed' };
  } finally {
    if (artifactId) port.discard(artifactId);
    port.cleanup(scope);
  }
  if (shutdown.aborted) return;
  const current = await currentRenderTarget(job, AbortSignal.timeout(6500));
  if (shutdown.aborted) return;
  await finishRender(
    job,
    current && !(signal.aborted && result.status === 'screenshot-ready')
      ? result
      : { status: 'stale' },
  );
}

const workerKey = Symbol.for('umami.analystRenderQueue.worker');
const shared = globalThis as typeof globalThis & { [workerKey]?: boolean };

/** One local runner per enabled built Next server; PostgreSQL admits across replicas. */
export function bootRenderWorker() {
  if (shared[workerKey] || !isAnalystRenderQueueEnabled() || !verifierLauncher()) return;
  const shutdown = new AbortController();
  process.once('SIGTERM', () => shutdown.abort());
  process.once('SIGINT', () => shutdown.abort());
  startRenderWorker(shutdown.signal);
}

function startRenderWorker(signal: AbortSignal) {
  if (shared[workerKey]) return;
  shared[workerKey] = true;
  void (async () => {
    while (!signal.aborted) {
      try {
        if (isAnalystRenderQueueEnabled() && isAnalystVerifierEnabled()) {
          const job = await claimRender();
          if (job) await runQueuedRender(job, signal);
        }
      } catch {
        // No receipt, identifiers, database URL or pixels in host logs. A crashed attempt is
        // recovered by the lease sweeper; database errors are retried at the polling cadence.
        console.error('Analyst render worker iteration failed');
      }
      await sleep(2000, undefined, { signal, ref: false }).catch(() => undefined);
    }
  })().finally(() => {
    shared[workerKey] = false;
  });
}
