import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { assertFixturePortsFree, waitForFixtureReady } from './startup.mjs';
import {
  fixtureReadyResponse,
  matchesFixtureProof,
} from '../../../src/lib/ai/fixture-readiness.mjs';

test('refuses an occupied port before sending HTTP', async () => {
  const listener = createServer(socket => socket.destroy()).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    await assert.rejects(assertFixturePortsFree([String(listener.address().port)]), /occupied/);
  } finally {
    listener.close();
  }
});

test('readiness accepts only the exact per-start proof, not a successful foreign heartbeat', async () => {
  const key = 'b'.repeat(64);
  const challenge = 'a'.repeat(64);
  const request = new Request('http://127.0.0.1:3341/api/heartbeat', {
    headers: { 'x-umami-fixture-start': challenge },
  });
  const good = fixtureReadyResponse(request, key);
  assert.equal(matchesFixtureProof(good, key, challenge), true);
  assert.equal(matchesFixtureProof(Response.json({ ok: true }), key, challenge), false);
  assert.equal(matchesFixtureProof(good, 'c'.repeat(64), challenge), false);
  assert.equal(matchesFixtureProof(good, key, 'd'.repeat(64)), false);
  assert.equal(fixtureReadyResponse(request, undefined).status, 404);
});

test('a restart cannot accept the previous invocation before touching application routes', async () => {
  const first = '1'.repeat(64);
  const replacement = '2'.repeat(64);
  let servingKey = first;
  const requests = [];
  const listener = createHttpServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    const response = fixtureReadyResponse(
      new Request('http://localhost/', { headers: req.headers }),
      servingKey,
    );
    res.writeHead(response.status, Object.fromEntries(response.headers)).end();
  }).listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const child = { pid: 42, exitCode: null, signalCode: null };
  const port = listener.address().port;
  try {
    await waitForFixtureReady(port, child, first, 1000);
    await assert.rejects(waitForFixtureReady(port, child, replacement, 150), /readiness/);
    servingKey = replacement;
    await waitForFixtureReady(port, child, replacement, 1000);
    assert.ok(requests.length >= 3);
    for (const { path, headers } of requests) {
      assert.equal(path, '/api/heartbeat');
      assert.ok(!JSON.stringify(headers).includes(first));
      assert.ok(!JSON.stringify(headers).includes(replacement));
    }
  } finally {
    listener.close();
  }
});
