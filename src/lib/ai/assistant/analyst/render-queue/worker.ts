import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { isAnalystRenderQueueEnabled, isAnalystVerifierEnabled } from '@/lib/analyst/flags';
import { isRestrictedLauncher, isFencedLauncher } from '@/lib/analyst-verifier/launcher.mjs';
import { restrictedVerifier, verifierLauncher } from '../deps';
import { currentRenderTarget } from './authority';
import { fixtureOverlapBarrier } from './fixture-overlap';
import {
  claimRender,
  finishRender,
  failRenderWithUnconfirmedCleanup,
  ownsLease,
  remainingRenderLeaseMs,
  reserveRenderCleanup,
  type RenderLease,
} from './store';

export async function runQueuedRender(
  job: RenderLease,
  shutdown: AbortSignal,
  createVerifier = restrictedVerifier,
) {
  const noRender = async () => {
    if (job.platformManaged) await finishRender(job, { status: 'failed' });
  };
  if (shutdown.aborted) return noRender();
  const started = performance.now();
  const lease = await remainingRenderLeaseMs(job, { forRender: true });
  const elapsed = performance.now() - started;
  const leaseMs = lease - elapsed;
  // Leave room for the container's independent 45s lifetime even if Docker cleanup fails.
  // Subtract time spent reading the DB conservatively; replica wall clocks need not agree.
  const remaining = Math.floor(job.platformManaged ? leaseMs : Math.min(90_000, leaseMs - 50_000));
  if (remaining <= 0 || shutdown.aborted) return noRender();
  const timeout = AbortSignal.timeout(remaining);
  const revoked = new AbortController();
  const signal = AbortSignal.any([shutdown, timeout, revoked.signal]);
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
  const allowed = await authorized().catch(error => {
    if (!signal.aborted) throw error;
    return false;
  });
  if (!allowed || signal.aborted) {
    if (job.platformManaged || !shutdown.aborted)
      await finishRender(job, { status: signal.aborted ? 'failed' : 'stale' });
    return;
  }
  let canvasPaused = false;
  const port = createVerifier(authorized, true, async () => {
    if (canvasPaused) return;
    canvasPaused = true;
    await fixtureOverlapBarrier('canvas', job.id, signal);
  });
  if (!port) {
    await noRender();
    throw new Error('verifier_unavailable');
  }
  // Every backend must prove cleanup once it could have launched. Reserve before sending
  // anything to a launcher, so DB or process loss while handling failure cannot drop the fence.
  if (!(await reserveRenderCleanup(job))) {
    await finishRender(job, { status: 'stale' });
    return;
  }
  let artifactId: string | undefined;
  let result: Parameters<typeof finishRender>[1];
  // Explicit Stop revokes the persisted task. Also observe it while Chromium is busy
  // and is not asking the host to authorize canvas or artifact reads.
  const checkRevocation = job.platformManaged
    ? setInterval(() => {
        void authorized().then(
          allowed => {
            if (!allowed) revoked.abort();
          },
          () => revoked.abort(),
        );
      }, 1000)
    : undefined;
  checkRevocation?.unref();
  try {
    const rendered = await port.render({
      scope,
      expectedWidgets: job.expectedWidgets.map(w => ({ ...w, executionId: '' })),
      signal,
    });
    artifactId = rendered.artifactId;
    await fixtureOverlapBarrier('cleanup', job.id, signal);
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
    // Normal launcher failure/cancellation can settle after cleanup. Unconfirmed cleanup
    // leaves the durable fence in place and also stops this replica's render loop.
    if (error instanceof Error && error.message === 'worker_cleanup_failed') {
      await failRenderWithUnconfirmedCleanup(job).catch(() => undefined);
      throw error;
    }
    result = { status: 'failed' };
  } finally {
    clearInterval(checkRevocation);
    if (artifactId) port.discard(artifactId);
    port.cleanup(scope);
  }
  if (job.platformManaged && timeout.aborted) {
    await finishRender(job, { status: 'failed' });
    return;
  }
  const settlementSignal = job.platformManaged ? signal : shutdown;
  const authoritySignal = AbortSignal.any([settlementSignal, AbortSignal.timeout(6500)]);
  const current =
    !settlementSignal.aborted &&
    (await currentRenderTarget(job, authoritySignal).catch(error => {
      if (!authoritySignal.aborted) throw error;
      return false;
    }));
  if (shutdown.aborted || (job.platformManaged && timeout.aborted)) {
    await finishRender(job, { status: 'failed' });
    return;
  }
  await finishRender(
    job,
    current && !(signal.aborted && result.status === 'screenshot-ready')
      ? result
      : current && timeout.aborted
        ? { status: 'failed' }
        : { status: 'stale' },
  );
}

const workerKey = Symbol.for('umami.analystRenderQueue.worker');
const shared = globalThis as typeof globalThis & { [workerKey]?: boolean };

/** One local runner per enabled built Next server; PostgreSQL admits across replicas. */
export function bootRenderWorker() {
  if (shared[workerKey] || !isAnalystRenderQueueEnabled()) return;
  const launcher = verifierLauncher();
  if (!launcher || isFencedLauncher(launcher)) return;
  const shutdown = new AbortController();
  process.once('SIGTERM', () => shutdown.abort());
  process.once('SIGINT', () => shutdown.abort());
  startRenderWorker(shutdown.signal, launcher);
}

function startRenderWorker(
  signal: AbortSignal,
  launcher: NonNullable<ReturnType<typeof verifierLauncher>>,
) {
  if (shared[workerKey]) return;
  const platformManaged = isRestrictedLauncher(launcher, 'native-managed');
  shared[workerKey] = true;
  let fenced = false;
  void (async () => {
    while (!signal.aborted && !isFencedLauncher(launcher)) {
      try {
        if (isAnalystRenderQueueEnabled() && isAnalystVerifierEnabled()) {
          const job = await claimRender({ platformManaged });
          if (job) await runQueuedRender(job, signal);
        }
      } catch (error) {
        if (error instanceof Error && error.message === 'worker_cleanup_failed') {
          fenced = true;
          console.error('Analyst render worker fenced after unconfirmed cleanup');
          return;
        }
        // No receipt, identifiers, database URL or pixels in host logs. Database errors
        // retry at the polling cadence without dropping an attempt's cleanup fence.
        console.error('Analyst render worker iteration failed');
      }
      await sleep(2000, undefined, { signal, ref: false }).catch(() => undefined);
    }
  })().finally(() => {
    if (!fenced) shared[workerKey] = false;
  });
}
