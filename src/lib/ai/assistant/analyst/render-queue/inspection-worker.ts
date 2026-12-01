import { setTimeout as sleep } from 'node:timers/promises';
import { isAnalystRenderQueueEnabled, isAnalystVerifierEnabled } from '@/lib/analyst/flags';
import { currentRenderTarget } from './authority';
import { inspectionObservations, inspectionReceipt } from './inspection-contract';
import { configuredVisionProvider, type VisionProvider } from './inspection-provider';
import {
  claimInspection,
  finishInspection,
  ownsDispatchedInspection,
  readInspectionEvidence,
  releaseInspection,
  startInspectionDispatch,
  type InspectionLease,
  type InspectionResult,
} from './inspection-store';
import { maintainInspectionQueue, unpackEvidence } from './store';

function enabled() {
  return isAnalystRenderQueueEnabled() && isAnalystVerifierEnabled();
}

export async function runQueuedInspection(
  job: InspectionLease,
  shutdown: AbortSignal,
  resolveProvider: () => Promise<VisionProvider | null> = configuredVisionProvider,
) {
  try {
    if (shutdown.aborted || !enabled()) return;
    // PostgreSQL fences remaining lease/work time; local elapsed time is bounded independently.
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(75_000)]);
    let result: InspectionResult;
    if (!(await currentRenderTarget(job, signal))) result = { status: 'stale' };
    else if (job.settlementOnly) result = { status: 'inspection-failed' };
    else result = await inspect(job, signal, resolveProvider);
    if (shutdown.aborted || !enabled()) return;
    await finishInspection(job, result, AbortSignal.any([shutdown, AbortSignal.timeout(6500)]));
  } finally {
    // Job/chat deletion is not capacity release. The exact attempt ends only once this
    // local call returns; a dead runner's slot expires at the original bounded deadline.
    await releaseInspection(job);
  }
}

async function inspect(
  job: InspectionLease,
  signal: AbortSignal,
  resolveProvider: () => Promise<VisionProvider | null>,
): Promise<InspectionResult> {
  const failed = { status: 'inspection-failed' } as const;
  const stale = { status: 'stale' } as const;
  const provider = await resolveProvider().catch(() => null);
  if (!provider) return failed;
  const row = await readInspectionEvidence(job);
  if (!row) return stale;
  let panels;
  let receipt;
  try {
    receipt = inspectionReceipt(job, row.receipt.receipt);
    panels = unpackEvidence(row.receipt, row.pixels).map((image, index) => ({
      image,
      view: receipt.views[index],
    }));
  } catch {
    return failed;
  }
  if (!(await allowed(provider))) return failed;
  // Fence the single dispatch in PG, then recheck current authority immediately before disclosure.
  if (!enabled()) return stale;
  signal.throwIfAborted();
  if (!(await startInspectionDispatch(job))) return stale;
  if (!(await currentRenderTarget(job, signal))) return stale;
  if (!(await ownsDispatchedInspection(job))) return stale;
  const providerSignal = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    if (!enabled()) return stale;
    providerSignal.throwIfAborted();
    const value = await provider.inspect(panels, providerSignal);
    providerSignal.throwIfAborted();
    if (!(await allowed(provider))) return failed;
    signal.throwIfAborted();
    return {
      status: 'inspected',
      receipt,
      observations: inspectionObservations(receipt.views, value),
    };
  } catch {
    // May already have generated/billed. No second disclosure after a dispatch reservation.
    return failed;
  }
}

async function allowed(provider: VisionProvider) {
  return provider.allowed().catch(() => false);
}

const workerKey = Symbol.for('umami.analystInspectionQueue.worker');
const shared = globalThis as typeof globalThis & { [workerKey]?: boolean };

export function bootInspectionWorker() {
  if (shared[workerKey] || !enabled()) return;
  const shutdown = new AbortController();
  process.once('SIGTERM', () => shutdown.abort());
  process.once('SIGINT', () => shutdown.abort());
  shared[workerKey] = true;
  const { signal } = shutdown;
  void (async () => {
    while (!signal.aborted) {
      try {
        if (enabled()) {
          await maintainInspectionQueue();
          const job = await claimInspection();
          if (job) await runQueuedInspection(job, signal);
        }
      } catch {
        console.error('Analyst inspection worker iteration failed');
      }
      await sleep(2000, undefined, { signal, ref: false }).catch(() => undefined);
    }
  })().finally(() => {
    shared[workerKey] = false;
  });
}
