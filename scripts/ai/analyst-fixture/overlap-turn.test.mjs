import assert from 'node:assert/strict';
import test from 'node:test';
import { readOverlapTurn } from './overlap-turn.mjs';

const chatId = '00000000-0000-4000-8000-000000000001';
const jobId = '00000000-0000-4000-8000-000000000002';
const names = [
  'analyst_discover',
  'analyst_commit_draft',
  'analyst_readback',
  'analyst_verify_render',
];
const result = value =>
  JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const part = (name, status, value) => ({
  type: 'part',
  part: { type: 'tool', name, status, result: result(value) },
});
const completed = [
  { type: 'start', chatId },
  ...names.slice(0, 3).map(name => part(name, 'done', { ok: true })),
  { type: 'visual-job', chatId, job: { id: jobId, status: 'queued' } },
  part(names.at(-1), 'done', { ok: true, status: 'queued', jobId }),
  { type: 'done', message: { status: 'done' } },
];
const frame = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
function response(events) {
  const bytes = Buffer.from(events.map(frame).join(''));
  return new Response(
    new ReadableStream({
      start(stream) {
        for (let i = 0; i < bytes.length; i += 19) stream.enqueue(bytes.subarray(i, i + 19));
        stream.close();
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

test('requires a complete turn and matching queued job event and verifier outcome across split chunks', async () => {
  assert.deepEqual(await readOverlapTurn(response(completed), chatId), { ok: true, jobId });
  assert.deepEqual(await readOverlapTurn(response(completed.slice(0, -1)), chatId), {
    ok: false,
    code: 'missing-done',
  });
  const mismatched = completed.map(event =>
    event.type === 'visual-job' ? { ...event, job: { ...event.job, id: chatId } } : event,
  );
  assert.deepEqual(await readOverlapTurn(response(mismatched), chatId), {
    ok: false,
    code: 'queue-event-mismatch',
  });
});

test('reports only allowlisted tool failures, not the model or nested result payload', async () => {
  const failure = code =>
    response([
      completed[0],
      part(names[0], 'error', { ok: false, code, message: 'private payload' }),
      completed.at(-1),
    ]);
  assert.deepEqual(await readOverlapTurn(failure('not_found'), chatId), {
    ok: false,
    code: 'tool-failed',
    tool: 'analyst_discover',
    reason: 'not_found',
  });
  assert.deepEqual(await readOverlapTurn(failure('untrusted-private-value'), chatId), {
    ok: false,
    code: 'tool-failed',
    tool: 'analyst_discover',
    reason: 'unknown',
  });
});

test('rejects an oversized stream and cancels its reader', async () => {
  let cancelled = false;
  const tooLarge = new Response(
    new ReadableStream({
      start(stream) {
        stream.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
      },
      cancel() {
        cancelled = true;
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  assert.deepEqual(await readOverlapTurn(tooLarge, chatId), { ok: false, code: 'stream-limit' });
  assert.equal(cancelled, true);
});
