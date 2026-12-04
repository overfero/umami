import { isAnalystRenderQueueEnabled, isAnalystVerifierEnabled } from '@/lib/analyst/flags';
import type { VisualJob } from '../../protocol';
import { currentRenderTarget } from './authority';
import {
  currentEvidenceStatus,
  invalidateRenderEvidence,
  isReadyRender,
  listChatRenders,
  readyRender,
  releaseAssistantRender,
  renewAssistantRender,
  takeAssistantRender,
  unpackEvidence,
  type RenderEvidence,
} from './store';

export async function chatVisualJobs(
  userId: string,
  chatId: string,
  signal: AbortSignal,
): Promise<VisualJob[] | null> {
  const rows = await listChatRenders(userId, chatId, isAnalystRenderQueueEnabled());
  if (!rows) return null;
  const jobs: VisualJob[] = [];
  for (const row of rows) {
    const stale =
      row.expired || !isAnalystVerifierEnabled() || !(await currentRenderTarget(row, signal));
    const hasEvidence = [
      'screenshot-ready',
      'inspecting',
      'inspected',
      'inspection-failed',
    ].includes(row.status);
    if (stale && hasEvidence) await invalidateRenderEvidence(row);
    // Re-read the status after authority checks; expiry, invalidation or settlement could win in between.
    let status = row.status;
    if (stale) status = 'stale';
    else if (hasEvidence) status = await currentEvidenceStatus(userId, chatId, row.id);
    jobs.push({ id: row.id, status });
  }
  return jobs;
}

export async function deliverAssistantRender(
  userId: string,
  chatId: string,
  id: string,
  signal: AbortSignal,
) {
  if (!isAnalystRenderQueueEnabled() || !isAnalystVerifierEnabled()) return null;
  const request = await readyRender(userId, chatId, id);
  if (!request || !(await currentRenderTarget(request, signal))) return null;
  const artifact = await takeAssistantRender(userId, chatId, id, signal);
  if (!artifact) return null;
  const release = (delivered: boolean) =>
    releaseAssistantRender(userId, id, artifact.token, delivered);
  try {
    if (!(await currentRenderTarget(artifact, signal))) {
      await release(false);
      return null;
    }
    signal.throwIfAborted();
    const images = unpackEvidence(artifact.evidence, artifact.pixels).map(image => ({
      mime: image.mime,
      data: image.bytes.toString('base64'),
      hash: image.hash,
    }));
    return {
      receipt: artifact.evidence.receipt,
      source: artifact.evidence.source,
      images,
      release,
      renew: () => renewAssistantRender(userId, id, artifact.token),
    };
  } catch (error) {
    await release(false).catch(() => undefined);
    throw error;
  }
}

/** Owner-only server read seam; never a chat/API tool, URL, or bearer credential. The worker
 * uses its own lease-fenced read and reauthorizes before disclosure and settlement. */
export async function readScreenshotReady(
  userId: string,
  chatId: string,
  id: string,
  signal: AbortSignal,
) {
  if (!isAnalystRenderQueueEnabled() || !isAnalystVerifierEnabled()) return null;
  signal.throwIfAborted();
  const artifact = await readyRender(userId, chatId, id);
  if (!artifact) return null;
  if (!(await currentRenderTarget(artifact, signal))) {
    await invalidateRenderEvidence({ id, userId, chatId });
    return null;
  }
  const evidence = artifact.evidence as RenderEvidence;
  const images = unpackEvidence(evidence, artifact.pixels);
  if (!(await isReadyRender(userId, chatId, id))) return null;
  signal.throwIfAborted();
  return { receipt: evidence.receipt, images };
}
