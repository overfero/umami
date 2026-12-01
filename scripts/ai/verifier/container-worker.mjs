// Runs INSIDE the network-less verifier container (see src/lib/analyst-verifier/launcher.mjs).
// Protocol: JSON lines on stdin/stdout only. The browser never opens a socket: every canvas
// request is fulfilled through the host over this channel; anything else is aborted in-browser.
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { renderJob } from '../../../src/lib/analyst-verifier/worker.mjs';
import { createArtifactStore } from '../../../src/lib/analyst-verifier/images.mjs';

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);

// A clean process exit does not flush a pipe. Await the write callback for the bounded final
// result (including screenshots); never log images or credentials when reporting transport loss.
async function finish(message) {
  const line = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(line) > 16 * 1024 * 1024) throw new Error('result_too_large');
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('stdout_timeout')), 5000);
    const onError = () => {
      clearTimeout(timeout);
      reject(new Error('stdout_failed'));
    };
    process.stdout.once('error', onError);
    process.stdout.write(line, error => {
      clearTimeout(timeout);
      process.stdout.removeListener('error', onError);
      if (error) reject(new Error('stdout_failed'));
      else resolve();
    });
  });
}
const waiting = new Map();
let sequence = 0;
const request = (type, payload) =>
  new Promise(resolve => {
    const id = ++sequence;
    waiting.set(id, resolve);
    send({ type, id, ...payload });
  });
const authorize = async scope => (await request('authorize', { scope })).allowed === true;
const transport = async ({ method, path, body }) => request('http', { method, path, body });

const controller = new AbortController();
let used = false;
let browser;
// Host death can leave a Docker attach request's stdin in an ambiguous state. Keep an
// independent container wall-clock limit, including launch and browser shutdown.
const native = process.env.UMAMI_NATIVE_RENDER_WORKER === '1';
const deadline = native ? 60_000 : 45_000;
setTimeout(() => {
  if (native) controller.abort();
  else process.exit(1);
}, deadline).unref();
createInterface({ input: process.stdin }).on('line', async line => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    process.exit(1);
  }
  if (message.type === 'authority' || message.type === 'http') {
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
    return;
  }
  if (message.type === 'cancel') return controller.abort();
  if (message.type !== 'job' || used) return;
  used = true;
  try {
    browser = await chromium.launch({ headless: true, ...(native ? { timeout: deadline } : {}) });
    if (controller.signal.aborted) throw new Error('cancelled_or_timeout');
    const artifacts = createArtifactStore({ authorize });
    const result = await renderJob({
      browser,
      origin: message.origin,
      capability: message.capability,
      scope: message.scope,
      expectedWidgets: message.expectedWidgets,
      authorize,
      artifacts,
      signal: controller.signal,
      ...(native ? { timeoutMs: deadline } : {}),
      transport,
    });
    const images = await artifacts.get(result.artifactId, message.scope);
    await browser.close();
    await finish({
      type: 'result',
      receipt: result.receipt,
      images: images.map(image => ({ mime: image.mime, data: image.bytes.toString('base64') })),
    });
  } catch (error) {
    try {
      // In direct mode, a launch failure is not proof that no child was spawned.
      if (native && !browser) process.exit(1);
      await browser?.close();
      const code = [
        'browser_errors',
        'browser_crashed',
        'clipped_canvas',
        'incomplete_coverage',
        'incomplete_receipt',
        'cancelled_or_timeout',
      ].includes(error?.message)
        ? error.message
        : 'render_unavailable';
      await finish({ type: 'failure', code });
    } catch {
      process.exit(1);
    }
  }
  process.exit(0);
});
process.stdin.on('end', () => {
  controller.abort();
  if (native && used) return; // Let the active job finish launch/close before acknowledgement.
  if (!browser) process.exit(0);
  else
    void browser.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
});
