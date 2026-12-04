import { setTimeout as sleep } from 'node:timers/promises';
import type { VisualJob } from '../../protocol';
import { canInspectImages } from '@/lib/ai/image-capability.mjs';

export async function waitForVisualRender({
  id,
  signal,
  read,
  onChange,
  expiresAt = Date.now() + 60_000,
}: {
  id: string;
  signal: AbortSignal;
  read: (signal: AbortSignal) => Promise<VisualJob[] | null>;
  onChange: (job: VisualJob) => void;
  expiresAt?: number;
}) {
  const wait = AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, expiresAt - Date.now()))]);
  let status: VisualJob['status'] = 'queued';
  while (!wait.aborted) {
    const controller = new AbortController();
    const pollSignal = AbortSignal.any([wait, controller.signal]);
    const jobs = await Promise.race([
      read(pollSignal).catch(() => null),
      sleep(3500, null, { signal: pollSignal }).catch(() => null),
    ]).finally(() => controller.abort());
    const job = jobs?.find(value => value.id === id);
    if (wait.aborted) break;
    if (job && job.status !== status) {
      status = job.status;
      onChange(job);
    }
    if (status !== 'queued' && status !== 'rendering') break;
    await sleep(1000, undefined, { signal: wait }).catch(() => undefined);
  }
  return status;
}

export async function renderToolResponse(
  scope: { userId: string; chatId: string; id: string; expiresAt?: number },
  signal: AbortSignal,
  imageCapability: object | undefined,
  onChange: (job: VisualJob) => void,
  onDelivery: (delivery: {
    release: (delivered: boolean) => Promise<number>;
    renew: () => Promise<number>;
  }) => void,
) {
  const { userId, chatId, id } = scope;
  const { chatVisualJobs, deliverAssistantRender } = await import('./service');
  const status = await waitForVisualRender({
    id,
    signal,
    read: signal => chatVisualJobs(userId, chatId, signal),
    expiresAt: scope.expiresAt,
    onChange,
  });
  if (status === 'screenshot-ready' && !signal.aborted && canInspectImages(imageCapability)) {
    const delivery = await deliverAssistantRender(userId, chatId, id, signal);
    if (delivery) {
      onDelivery(delivery);
      onChange({ id, status: 'inspecting' });
      return {
        json: {
          ok: true,
          status: 'rendered',
          receipt: delivery.receipt,
          ...(delivery.source ? { source: delivery.source } : {}),
          message:
            delivery.source === 'user_browser'
              ? 'User-browser captures for the saved revision; pixels are not independently attested. Assess only what is visible, noting gaps. Do not certify data or the full board from these images.'
              : 'Screenshots of the saved revision. Assess them against the user’s request. Rendering alone is not verification.',
        },
        images: delivery.images,
      };
    }
  }
  const pending = status === 'queued' || status === 'rendering';
  return {
    json: {
      ok: pending,
      jobId: id,
      status,
      visualStatus: 'visual_pending',
      message: pending
        ? 'The board is saved; rendering is still pending. Do not claim visual verification.'
        : 'The board is saved, but has not been visually verified. No screenshots were delivered to you.',
    },
  };
}
