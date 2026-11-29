import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { CHALLENGE_HEADER, matchesFixtureProof } from '../../../src/lib/ai/fixture-readiness.mjs';

export function validateFixturePorts(ports) {
  const selected = ports.filter(port => port !== undefined);
  if (
    selected.some(
      port =>
        !/^[1-9]\d{3,4}$/.test(port) ||
        +port < 1024 ||
        +port > 65535 ||
        ['3000', '3317'].includes(port),
    ) ||
    new Set(selected).size !== selected.length
  )
    throw new Error('Refusing shared or invalid port');
}
// Probe the exact bind before generating secrets or making requests. This is not a
// reservation across spawn: the authenticated readiness response closes that race.
export async function assertFixturePortsFree(ports) {
  validateFixturePorts(ports);
  for (const port of ports.filter(value => value !== undefined)) {
    await new Promise((resolve, reject) => {
      const listener = createServer();
      listener.once('error', () => reject(new Error('Fixture port occupied or cannot bind')));
      listener.listen({ port: Number(port), host: '127.0.0.1', exclusive: true }, () =>
        listener.close(error =>
          error ? reject(new Error('Fixture port probe failed')) : resolve(),
        ),
      );
    });
  }
}

export async function waitForFixtureReady(port, child, key, timeout = 60_000) {
  const deadline = performance.now() + timeout;
  while (
    performance.now() < deadline &&
    child.pid &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    const challenge = randomBytes(32).toString('hex');
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/heartbeat`, {
        headers: { [CHALLENGE_HEADER]: challenge },
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(
          Math.min(1000, Math.max(1, Math.ceil(deadline - performance.now()))),
        ),
      });
      const matches = matchesFixtureProof(response, key, challenge);
      await response.body?.cancel().catch(() => undefined);
      if (matches && child.exitCode === null && child.signalCode === null) return;
    } catch {
      // No request headers, secret or foreign response spill into diagnostics.
    }
    await sleep(100);
  }
  throw new Error('Fixture invocation readiness could not be verified');
}

/** A lease is created only after provisioning succeeds. Cleanup must independently verify its
 * root/nonce/database receipt and namespace owner; no broad cleanup on failed provision.
 */
export async function withOwnedFixtureStartup({
  ports,
  provision,
  run,
  cleanup,
  success = undefined,
}) {
  validateFixturePorts(ports);
  let lease;
  let result;
  try {
    lease = await provision();
    result = await run(lease);
  } finally {
    if (lease) await cleanup(lease);
  }
  // Only reached after a clean run AND successful ownership-checked DB cleanup.
  if (success) await success(lease);
  return result;
}
