import { z } from 'zod';
import { checkAuth } from '@/lib/auth';
import { isAnalystBrowserCaptureEnabled } from '@/lib/analyst/flags';
import { validateImage } from '@/lib/analyst-verifier/images.mjs';
import { prepareVerifierWidgets, type RestrictedReceipt } from '../deps';
import { currentRenderTarget } from './authority';
import { claimRender, currentBrowserClaim, finishRender } from './store';

import {
  BROWSER_CAPTURE_BODY_LIMIT,
  browserCaptureSubmission,
  type BrowserCapturePanel,
} from './browser-capture-contract';

async function boundedJson(request: Request, signal: AbortSignal) {
  if (!request.body) throw new Error('missing body');
  signal.throwIfAborted();
  const reader = request.body.getReader();
  const cancelRead = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancelRead, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BROWSER_CAPTURE_BODY_LIMIT) throw new Error('body too large');
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancelRead);
    cancelRead();
  }
  signal.throwIfAborted();
  try {
    return browserCaptureSubmission.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  } catch {
    throw new Error('invalid capture body');
  }
}

export function browserPanels(panels: BrowserCapturePanel[]) {
  const widths = new Map<number, { offset: number; height: number }>();
  const images = panels.map(({ width, offset, png }) => {
    const bytes = Buffer.from(png, 'base64');
    if (bytes.toString('base64') !== png) throw new Error('noncanonical png');
    const hash = validateImage(bytes, 'image/png');
    const height = bytes.readUInt32BE(20);
    const previous = widths.get(width);
    if (
      bytes.readUInt32BE(16) !== width ||
      height > (width === 390 ? 844 : 1000) ||
      (previous === undefined
        ? offset !== 0
        : previous.height !== (width === 390 ? 844 : 1000) ||
          offset !== previous.offset + previous.height - 80)
    )
      throw new Error('invalid browser panel');
    widths.set(width, { offset, height });
    return { bytes, hash, width, height, offset };
  });
  if (widths.size !== 2) throw new Error('missing viewport');
  return images;
}

type Context = { params: Promise<{ chatId: string; jobId: string }> };

export async function browserCapture(request: Request, { params }: Context) {
  const reply = (json: unknown, status = 200) =>
    Response.json(json, { status, headers: { 'Cache-Control': 'private, no-store' } });
  if (!isAnalystBrowserCaptureEnabled()) return reply(null, 404);
  if (request.headers.get('sec-fetch-site') === 'cross-site') return reply(null, 404);
  const { chatId, jobId } = await params;
  if (![chatId, jobId].every(id => z.uuid().safeParse(id).success)) return reply(null, 404);
  const auth = await checkAuth(request);
  if (
    auth?.authType !== 'session' ||
    !auth.user?.id ||
    auth.twoFactorSetupPending ||
    auth.passwordChangeRequired
  )
    return reply(null, 401);
  const userId = auth.user.id;
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(55_000)]);
  const job =
    request.method === 'POST'
      ? await claimRender({ browserJob: { id: jobId, chatId, userId } })
      : await currentBrowserClaim(userId, chatId, jobId);
  if (!job) return reply(null, 409);
  const authorize = () => currentRenderTarget(job, signal);
  try {
    if (!(await authorize())) throw new Error('revoked');
    if (request.method === 'POST') {
      const widgets = await prepareVerifierWidgets(
        job,
        job.expectedWidgets,
        signal,
        authorize,
        true,
      );
      signal.throwIfAborted();
      return reply({
        scope: {
          boardId: job.boardId,
          boardRevision: job.boardRevision,
          analysisRevisions: job.analysisRevisions,
        },
        widgets,
      });
    }
    const data = await boundedJson(request, signal);
    if ('failed' in data) {
      await finishRender(job, { status: 'failed' });
      return reply({ ok: true });
    }
    const images = browserPanels(data.panels);
    if (!(await authorize())) throw new Error('revoked');
    signal.throwIfAborted();
    // Browser pixels are user-supplied, not attested renderer evidence. Do not fabricate widget receipts.
    const receipt: RestrictedReceipt = {
      boardId: job.boardId,
      boardRevision: job.boardRevision,
      analysisRevisions: job.analysisRevisions,
      status: 'rendered_not_inspected',
      completedAt: new Date().toISOString(),
      errors: [],
      views: images.map(p => ({
        viewport: { width: p.width, height: p.height },
        hash: p.hash,
        offset: p.offset,
        widgets: [],
      })),
    };
    const published = await finishRender(job, {
      status: 'screenshot-ready',
      evidence: { receipt, lengths: images.map(p => p.bytes.length), source: 'user_browser' },
      pixels: Buffer.concat(images.map(p => p.bytes)),
    });
    return published ? reply({ ok: true }) : reply(null, 409);
  } catch {
    await finishRender(job, { status: 'failed' }).catch(() => undefined);
    return reply(null, 422);
  }
}
