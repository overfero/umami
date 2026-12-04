import { toCanvas } from 'html-to-image';
import { ASSISTANT_API } from '@/lib/ai/assistant/protocol';
import { getClientAuthToken } from '@/lib/client';

type Width = 390 | 1440;
type Panel = { width: Width; offset: number; png: string };
const pngPrefix = 'data:image/png;base64,';

async function captureViewport(
  payload: unknown,
  width: Width,
  height: number,
  signal: AbortSignal,
  available: number,
) {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.inert = true;
  Object.assign(frame.style, {
    position: 'fixed',
    top: '0',
    left: '-20000px',
    width: `${width}px`,
    height: `${height}px`,
    border: '0',
    pointerEvents: 'none',
  });
  const origin = window.location.origin;
  const listen = (event: MessageEvent) => {
    if (
      event.origin === origin &&
      event.source === frame.contentWindow &&
      event.data?.type === 'umami-board-capture-ready'
    )
      frame.contentWindow?.postMessage({ type: 'umami-board-capture', payload }, origin);
  };
  window.addEventListener('message', listen);
  frame.src = `${process.env.basePath || ''}/browser-board-capture`;
  document.body.append(frame);
  const remove = () => frame.remove();
  signal.addEventListener('abort', remove, { once: true });
  try {
    let node: HTMLElement | null = null;
    while (!signal.aborted) {
      const receipt = (
        frame.contentWindow as
          | (Window & { __verifierReceipt?: { widgets: { state: string }[] } })
          | null
      )?.__verifierReceipt;
      if (receipt) {
        if (receipt.widgets.some(widget => !['rendered', 'empty'].includes(widget.state)))
          throw new Error('Widget not ready');
        node = frame.contentDocument?.querySelector('[data-verifier-canvas]') ?? null;
        if (node) break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    signal.throwIfAborted();
    if (!node) throw new Error('Canvas unavailable');
    // Layout runs in a real viewport. Capture a bounded board and then split its pixels, rather
    // than scaling the desktop shot to look mobile. Do not silently omit content below the fold.
    const fullHeight = Math.ceil(node.getBoundingClientRect().height);
    const step = height - 80;
    if (
      fullHeight <= 0 ||
      available < 1 ||
      fullHeight > height + (available - 1) * step ||
      node.scrollWidth > width ||
      node.offsetWidth !== width
    )
      throw new Error('Capture exceeds viewport budget');
    await Promise.race([
      node.ownerDocument.fonts.ready,
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
    ]);
    signal.throwIfAborted();
    const raster = await toCanvas(node, {
      width,
      height: fullHeight,
      pixelRatio: 1,
      skipAutoScale: true,
    });
    signal.throwIfAborted();
    const panels: Panel[] = [];
    for (let offset = 0; offset < fullHeight; offset += step) {
      const panel = document.createElement('canvas');
      panel.width = width;
      panel.height = Math.min(height, fullHeight - offset);
      const context = panel.getContext('2d');
      if (!context) throw new Error('Canvas unavailable');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, panel.height);
      context.drawImage(raster, 0, offset, width, panel.height, 0, 0, width, panel.height);
      const image = panel.toDataURL('image/png');
      if (
        !image.startsWith(pngPrefix) ||
        image.length - pngPrefix.length > Math.ceil((1024 * 1024) / 3) * 4
      )
        throw new Error('Capture exceeds pixel budget');
      panels.push({ width, offset, png: image.slice(pngPrefix.length) });
      if (offset + panel.height >= fullHeight) break;
    }
    return panels;
  } finally {
    signal.removeEventListener('abort', remove);
    window.removeEventListener('message', listen);
    remove();
  }
}

export async function captureBoardForChat(chatId: string, jobId: string, turn: AbortSignal) {
  const signal = AbortSignal.any([turn, AbortSignal.timeout(52_000)]);
  const url = `${process.env.basePath || ''}/api${ASSISTANT_API.browserCapture(chatId, jobId)}`;
  const headers = {
    authorization: `Bearer ${getClientAuthToken()}`,
    'Content-Type': 'application/json',
  };
  try {
    const start = await fetch(url, { method: 'POST', headers, signal, cache: 'no-store' });
    if (!start.ok) return;
    const payload = await start.json();
    const wide = await captureViewport(payload, 1440, 1000, signal, 5);
    const narrow = await captureViewport(payload, 390, 844, signal, 6 - wide.length);
    const submitted = await fetch(url, {
      method: 'PUT',
      headers,
      signal,
      body: JSON.stringify({ panels: [...wide, ...narrow] }),
    });
    if (!submitted.ok) throw new Error('Capture rejected');
  } catch {
    if (!turn.aborted)
      await fetch(url, {
        method: 'PUT',
        headers,
        signal: AbortSignal.timeout(2000),
        body: '{"failed":true}',
      }).catch(() => undefined);
  }
}
