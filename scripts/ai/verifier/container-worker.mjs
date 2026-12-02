// Runs INSIDE the network-less verifier container (see src/lib/analyst-verifier/launcher.mjs).
// Protocol: JSON lines on stdin/stdout only. The browser never opens a socket: every canvas
// request is fulfilled through the host over this channel; anything else is aborted in-browser.
import childProcess from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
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
const controller = new AbortController();
const cancelled = () => new Error('cancelled_or_timeout');
controller.signal.addEventListener(
  'abort',
  () => {
    for (const { reject } of waiting.values()) reject(cancelled());
    waiting.clear();
  },
  { once: true },
);
let sequence = 0;
const request = (type, payload) =>
  new Promise((resolve, reject) => {
    if (controller.signal.aborted) return reject(cancelled());
    const id = ++sequence;
    waiting.set(id, { resolve, reject });
    send({ type, id, ...payload });
  });
const authorize = async scope => (await request('authorize', { scope })).allowed === true;
const transport = async ({ method, path, body }) => request('http', { method, path, body });

let used = false;
let browser;
let browserProcess;
let launched;
let spawnPrevented = false;
let killingBrowser;

async function confirmGroupGone({ child, done }) {
  await done;
  // The leader's close is insufficient. Probe the numeric group without signaling it
  // after reaping the leader: its ID could already refer to an unrelated group.
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      process.kill(-child.pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await sleep(50);
  }
  throw new Error('chromium_group_cleanup_unconfirmed');
}

function killOwnedBrowser() {
  if (!killingBrowser && launched) {
    if (
      !launched.closed &&
      launched.child.exitCode === null &&
      launched.child.signalCode === null
    ) {
      try {
        process.kill(-launched.child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') return Promise.reject(error);
      }
    }
    killingBrowser = launched.done;
  }
  return killingBrowser;
}

async function launchNative() {
  // Dedicated one-job process, with Playwright pinned in the staged runtime. Capture its
  // actual detached Chromium child synchronously at spawn, before the pipe handshake.
  const spawn = childProcess.spawn;
  childProcess.spawn = function (file, args, options) {
    if (!options?.detached || !args.includes('--remote-debugging-pipe'))
      return spawn.call(this, file, args, options);
    if (launched) throw new Error('unexpected_chromium_relaunch');
    if (controller.signal.aborted) {
      spawnPrevented = true;
      throw cancelled();
    }
    const child = spawn.call(this, file, args, options);
    if (!child.pid) return child;
    const attempt = { child, closed: false };
    attempt.done = new Promise(resolve =>
      child.once('close', () => {
        attempt.closed = true;
        resolve();
      }),
    );
    launched = attempt;
    return child;
  };
  try {
    return await chromium.launch({ headless: true, timeout: deadline });
  } finally {
    childProcess.spawn = spawn;
  }
}

// The pinned in-process Playwright launcher owns only this job's Chromium process group.
// Start teardown immediately on cancellation, even if normal close is already pending.
controller.signal.addEventListener(
  'abort',
  () => {
    void killOwnedBrowser()?.catch(() => undefined);
  },
  { once: true },
);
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
    waiting.get(message.id)?.resolve(message);
    waiting.delete(message.id);
    return;
  }
  if (message.type === 'cancel') return controller.abort();
  if (message.type !== 'job' || used) return;
  used = true;
  let response;
  try {
    browser = native ? await launchNative() : await chromium.launch({ headless: true });
    if (native) {
      // Version-pinned Playwright internal: use the owning process handle without launching
      // a discovery or WebSocket listener. Setup proof must pass after any Playwright upgrade.
      browserProcess = browser._connection?.toImpl?.(browser)?.options?.browserProcess;
      if (!launched || typeof browserProcess?.close !== 'function') {
        await browser.close();
        process.exit(1);
      }
    }
    if (controller.signal.aborted) throw cancelled();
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
    response = {
      type: 'result',
      receipt: result.receipt,
      images: images.map(image => ({ mime: image.mime, data: image.bytes.toString('base64') })),
    };
  } catch (error) {
    if (native && !browserProcess && !launched && !spawnPrevented) process.exit(1);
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
    response = { type: 'failure', code: controller.signal.aborted ? 'cancelled_or_timeout' : code };
  } finally {
    try {
      if (browserProcess) {
        if (controller.signal.aborted) await killOwnedBrowser();
        else {
          try {
            await browserProcess.close();
          } catch {
            await killOwnedBrowser();
          }
          await killingBrowser;
        }
      } else if (native) {
        await killOwnedBrowser();
      } else {
        await browser?.close();
      }
      if (launched) await confirmGroupGone(launched);
    } catch {
      process.exit(1);
    }
  }
  try {
    await finish(response);
  } catch {
    process.exit(1);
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
