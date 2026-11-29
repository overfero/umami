// Only the synthetic fixture starts Next with this per-process secret. Send a fresh
// public challenge, never the secret itself: even a listener winning a bind race
// cannot learn the key or echo a proof for it.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const CHALLENGE_HEADER = 'x-umami-fixture-start';
const PROOF_HEADER = 'x-umami-fixture-proof';
const hex = /^[a-f0-9]{64}$/;
const proof = (key, challenge) => createHmac('sha256', key).update(challenge).digest('hex');

export function fixtureReadyResponse(request, key) {
  const challenge = request.headers.get(CHALLENGE_HEADER);
  const headers = { 'Cache-Control': 'private, no-store' };
  return hex.test(key ?? '') && hex.test(challenge ?? '')
    ? new Response(null, {
        status: 204,
        headers: { ...headers, [PROOF_HEADER]: proof(key, challenge) },
      })
    : new Response(null, { status: 404, headers });
}

export function matchesFixtureProof(response, key, challenge) {
  const actual = response.headers.get(PROOF_HEADER);
  return (
    response.status === 204 &&
    hex.test(actual ?? '') &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(proof(key, challenge)))
  );
}
