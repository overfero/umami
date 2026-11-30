// External fixture driver only. Never return raw events, tool output, or response text.
const TOOLS = [
  'analyst_discover',
  'analyst_commit_draft',
  'analyst_readback',
  'analyst_verify_render',
];
const TOOL_FAILURES = new Set([
  'not_found',
  'denied',
  'conflict',
  'invalid_arguments',
  'budget_exhausted',
  'verifier_unavailable',
  'render_not_queued',
  'execution_failed',
  'result_too_large',
]);
const STREAM_LIMIT = 2 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const fail = code => ({ ok: false, code });

function toolResult(part) {
  try {
    const result = JSON.parse(part.result);
    return JSON.parse(result.content.find(item => item.type === 'text').text);
  } catch {
    // Other completed results can be truncated by the UI transport; the render result cannot.
    return null;
  }
}

// The caller supplies a fetch deadline spanning headers AND body. This reader additionally
// caps bytes and consumes the stream through EOF, not just the first HTTP 200 or queue event.
export async function readOverlapTurn(response, chatId) {
  if (
    !/^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '') ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => undefined);
    return fail('not-sse');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let buffer = '';
  let started = false;
  let terminal;
  const completed = [];
  let queueEvent;
  let queuedJob;
  let toolFailure;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > STREAM_LIMIT) return fail('stream-limit');
      buffer += decoder.decode(value, { stream: true });
      for (
        let boundary = buffer.indexOf('\n\n');
        boundary !== -1;
        boundary = buffer.indexOf('\n\n')
      ) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const match = /^event: ([a-z_-]+)\ndata: (.+)$/.exec(frame);
        if (!match || terminal) return fail('invalid-frame');
        const event = JSON.parse(match[2]);
        if (event?.type !== match[1]) return fail('invalid-frame');
        if (event.type === 'start') {
          if (started || event.chatId !== chatId) return fail('wrong-chat');
          started = true;
        } else if (!started) return fail('missing-start');
        if (event.type === 'done' || event.type === 'error')
          terminal = event.type === 'done' && event.message?.status === 'done' ? 'done' : 'failed';
        if (event.type === 'visual-job') {
          if (
            queueEvent ||
            event.chatId !== chatId ||
            event.job?.status !== 'queued' ||
            !uuid.test(event.job?.id ?? '')
          )
            return fail('invalid-queue-event');
          queueEvent = event.job.id;
        }
        const part = event.type === 'part' && event.part;
        if (part?.type !== 'tool' || part.status === 'running') continue;
        if (!TOOLS.includes(part.name)) return fail('unexpected-tool');
        completed.push(part.name);
        const result = toolResult(part);
        if (part.status !== 'done' || result?.ok === false) {
          toolFailure ??= {
            ...fail('tool-failed'),
            tool: part.name,
            reason: TOOL_FAILURES.has(result?.code) ? result.code : 'unknown',
          };
        }
        if (
          part.name === 'analyst_verify_render' &&
          result?.ok === true &&
          result.status === 'queued' &&
          uuid.test(result.jobId ?? '')
        )
          queuedJob = result.jobId;
      }
    }
    if (buffer + decoder.decode()) return fail('incomplete-frame');
    if (toolFailure) return toolFailure;
    if (terminal !== 'done') return fail(terminal ? 'turn-failed' : 'missing-done');
    if (completed.join(',') !== TOOLS.join(',')) return fail('missing-tools');
    if (!queuedJob) return fail('missing-enqueue-result');
    if (queueEvent !== queuedJob) return fail('queue-event-mismatch');
    return { ok: true, jobId: queuedJob };
  } catch {
    return fail('unreadable-stream');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
