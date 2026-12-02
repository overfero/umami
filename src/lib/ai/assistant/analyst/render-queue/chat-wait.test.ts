import { expect, it, vi } from 'vitest';
import { syntheticImageCapabilityForTests } from '@/lib/ai/image-capability.mjs';
import { renderToolResponse, waitForVisualRender } from './chat-wait';

const service = vi.hoisted(() => ({ chatVisualJobs: vi.fn(), deliverAssistantRender: vi.fn() }));
vi.mock('./service', () => service);

it('reports render progress and stops waiting without waiting for vision', async () => {
  const read = vi
    .fn()
    .mockResolvedValueOnce([
      { id: 'other', status: 'inspected' },
      { id: 'job', status: 'rendering' },
    ])
    .mockResolvedValueOnce([{ id: 'job', status: 'inspecting' }]);
  const onChange = vi.fn();
  await expect(
    waitForVisualRender({ id: 'job', signal: new AbortController().signal, read, onChange }),
  ).resolves.toBe('inspecting');
  expect(onChange.mock.calls).toEqual([
    [{ id: 'job', status: 'rendering' }],
    [{ id: 'job', status: 'inspecting' }],
  ]);
  expect(read).toHaveBeenCalledTimes(2);
});

it('returns failed immediately for a failed render', async () => {
  const failed = { id: 'job', status: 'failed' } as const;
  const onChange = vi.fn();
  await expect(
    waitForVisualRender({
      id: 'job',
      signal: new AbortController().signal,
      read: async () => [failed],
      onChange,
    }),
  ).resolves.toBe('failed');
  expect(onChange).toHaveBeenCalledExactlyOnceWith(failed);
});

it('delivers images to the same tool call only with vision capability', async () => {
  service.chatVisualJobs.mockResolvedValue([{ id: 'job', status: 'screenshot-ready' }]);
  const release = vi.fn();
  const renew = vi.fn();
  const images = [{ mime: 'image/png', hash: 'hash', data: 'fixture' }];
  service.deliverAssistantRender.mockResolvedValue({
    images,
    release,
    renew,
    receipt: { boardRevision: 3 },
  });
  const scope = { userId: 'owner', chatId: 'chat', id: 'job' };
  const signal = new AbortController().signal;
  const onChange = vi.fn();
  const onDelivery = vi.fn();
  const unavailable = await renderToolResponse(scope, signal, undefined, onChange, onDelivery);
  expect(unavailable).toMatchObject({ json: { ok: false, visualStatus: 'visual_pending' } });
  expect(service.deliverAssistantRender).not.toHaveBeenCalled();
  const response = await renderToolResponse(
    scope,
    signal,
    syntheticImageCapabilityForTests(),
    onChange,
    onDelivery,
  );
  expect(response).toMatchObject({
    json: { ok: true, status: 'rendered', receipt: { boardRevision: 3 } },
    images,
  });
  expect(onDelivery).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ release, renew }));
  expect(onChange).toHaveBeenLastCalledWith({ id: 'job', status: 'inspecting' });
});

it('closing the stream stops waiting without reporting a render failure', async () => {
  const controller = new AbortController();
  const onChange = vi.fn();
  await expect(
    waitForVisualRender({
      id: 'job',
      signal: controller.signal,
      read: async () => {
        controller.abort();
        return null;
      },
      onChange,
    }),
  ).resolves.toBe('queued');
  expect(onChange).not.toHaveBeenCalled();
});
