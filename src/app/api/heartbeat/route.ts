import { CHALLENGE_HEADER, fixtureReadyResponse } from '@/lib/ai/fixture-readiness.mjs';

export async function GET(request: Request) {
  if (request.headers.has(CHALLENGE_HEADER)) {
    return fixtureReadyResponse(request, process.env.ANALYST_FIXTURE_START_KEY);
  }
  return Response.json({ ok: true });
}
