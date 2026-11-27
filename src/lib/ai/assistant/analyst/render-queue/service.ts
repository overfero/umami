import { isAnalystRenderQueueEnabled, isAnalystVerifierEnabled } from '@/lib/analyst/flags';
import type { VisualJob } from '../../protocol';
import { currentRenderTarget } from './authority';
import {
  clearReadyRender,
  isReadyRender,
  listChatRenders,
  readyRender,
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
    if (stale && row.status === 'screenshot-ready') await clearReadyRender(row);
    // Don't report readiness if an expiry/cascade/invalidating poll won during authorization.
    const cleared =
      row.status === 'screenshot-ready' && !stale && !(await isReadyRender(userId, chatId, row.id));
    jobs.push({ id: row.id, status: stale || cleared ? 'stale' : row.status });
  }
  return jobs;
}

/** Server-only seam for a future inspector; never a chat/API tool, URL, or bearer credential.
 * Consumers must reauthorize again at any external disclosure and final result write. */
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
    await clearReadyRender({ id, userId, chatId });
    return null;
  }
  const evidence = artifact.evidence as RenderEvidence;
  const images = unpackEvidence(evidence, artifact.pixels);
  if (!(await isReadyRender(userId, chatId, id))) return null;
  signal.throwIfAborted();
  return { receipt: evidence.receipt, images };
}
