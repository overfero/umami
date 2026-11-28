// Called only by the disposable built fixture launcher. No interception of application requests,
// no remote provider and no substituted renderer. The launcher owns both server lifetimes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { chromium, expect, request } from '@playwright/test';
import { fixtureSchema } from '../../../src/lib/ai/fixture-database.mjs';

// Classify only the fixture's own routes. Never log URLs, headers, bodies, or console/error text.
function assistantRequest(req, origin) {
  const url = URL.parse(req.url());
  if (url?.origin !== origin) return null;
  const method = req.method();
  if (url.pathname === '/api/ai/assistant/chats') {
    if (method === 'GET') return 'history';
    if (method === 'POST') return 'create-chat';
  }
  if (method === 'POST' && /^\/api\/ai\/assistant\/chats\/[0-9a-f-]{36}\/turn$/i.test(url.pathname))
    return 'turn';
  if (method === 'GET' && /^\/api\/ai\/assistant\/chats\/[0-9a-f-]{36}\/visual-jobs$/i.test(url.pathname))
    return 'poll';
  return null;
}

export async function testVisualQueue({ port, databaseUrl, restartWithWorker }) {
  const schema = fixtureSchema(databaseUrl);
  assert.match(schema ?? '', /^analyst_fixture_[a-f0-9]{24}$/);
  const origin = `http://127.0.0.1:${port}`;
  const api = await request.newContext({ baseURL: origin, maxRedirects: 0 });
  const browser = await chromium.launch();
  const sql = statement =>
    execFileSync(
      join(process.env.PG_BIN ?? '', 'psql'),
      [
        '-XAt',
        '-h',
        '127.0.0.1',
        '-p',
        '25432',
        '-U',
        'ai_synthetic',
        '-d',
        'ai_synthetic',
        '-v',
        'ON_ERROR_STOP=1',
      ],
      { input: `set search_path to ${schema};\n${statement}`, encoding: 'utf8' },
    ).trim();
  const chats = '/api/ai/assistant/chats';
  const title = 'Build a synthetic pageviews board for the visual queue';
  let stage = 'starting fixture';
  let page;
  const network = [];
  let turnRequests = 0;
  const issues = { consoleErrors: 0, pageErrors: 0 };
  function record(event, req, status) {
    const route = assistantRequest(req, origin);
    if (!route) return;
    if (event === 'request' && route === 'turn') turnRequests++;
    if (network.length >= 20) network.shift();
    network.push({ event, route, ...(status === undefined ? {} : { status }) });
  }
  try {
    await expect
      .poll(
        async () => {
          try {
            return (await api.get('/api/heartbeat')).status();
          } catch {
            return 0;
          }
        },
        { timeout: 60_000 },
      )
      .toBe(200);
    const login = await api.post('/api/auth/login', {
      data: { username: 'admin', password: 'umami' },
    });
    assert.equal(login.status(), 200);
    const loginToken = (await login.json()).token;
    const password = await api.post('/api/me/password', {
      headers: { authorization: `Bearer ${loginToken}` },
      data: { currentPassword: 'umami', newPassword: 'Synthetic-visual-queue-01!' },
    });
    assert.equal(password.status(), 200);
    const { token } = await password.json();
    const headers = { authorization: `Bearer ${token}` };
    const context = await browser.newContext();
    await context.addInitScript(
      auth => localStorage.setItem('umami.auth', JSON.stringify(auth)),
      token,
    );
    const open = async () => {
      const tab = await context.newPage();
      page = tab;
      tab.on('request', req => record('request', req));
      tab.on('response', res => record('response', res.request(), res.status()));
      tab.on('requestfailed', req => record('failed', req));
      tab.on('console', message => {
        if (message.type() === 'error') issues.consoleErrors++;
      });
      tab.on('pageerror', () => {
        issues.pageErrors++;
      });
      await tab.goto(`${origin}/assistant`);
      return tab;
    };
    stage = 'opening assistant';
    const first = await open();
    const message = first.getByRole('textbox', { name: 'Message Assistant' });
    const send = first.getByRole('button', { name: 'Send message', exact: true });
    const log = first.getByRole('log', { name: 'Messages' });
    stage = 'waiting for composer readiness';
    await message.fill(title);
    // Unlike Enter on the textarea, the enabled submit button is gated by history loading.
    await expect(send).toBeEnabled({ timeout: 15_000 });
    stage = 'submitting through the composer';
    const [response] = await Promise.all([
      first.waitForResponse(res => assistantRequest(res.request(), origin) === 'turn', {
        timeout: 15_000,
      }),
      send.click({ timeout: 10_000 }),
    ]);
    stage = 'checking turn HTTP status and SSE type';
    assert.equal(response.status(), 200, 'Assistant rejected the submitted turn');
    assert.match(response.headers()['content-type'] ?? '', /^text\/event-stream\b/);
    stage = 'checking submitted prompt and timeline';
    assert.equal(
      response.request().postDataJSON()?.message === title,
      true,
      'Turn did not send the fixture prompt',
    );
    await expect(log.getByText(title, { exact: true })).toBeVisible({ timeout: 5000 });
    stage = 'waiting for queued status and stream settlement';
    await expect(first.getByText('Visual check: queued')).toBeVisible({ timeout: 120_000 });
    await expect(log).toHaveAttribute('aria-busy', 'false');
    stage = 'checking queued job and chat isolation';
    const list = await (await api.get(chats, { headers })).json();
    const { id } = list.find(chat => chat.title === title);
    assert.match(id, /^[0-9a-f-]{36}$/);
    const path = `${chats}/${id}/visual-jobs`;
    const queuedResponse = await api.get(path, { headers });
    assert.equal(queuedResponse.status(), 200);
    assert.match(queuedResponse.headers()['cache-control'], /private.*no-store/);
    const [queued] = await queuedResponse.json();
    assert.match(queued.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(queued, { id: queued.id, status: 'queued' });
    assert.equal((await api.get(path)).status(), 401);
    const created = await api.post('/api/users', {
      headers,
      data: { username: 'visual-queue-stranger', password: 'Synthetic-only-01!', role: 'user' },
    });
    assert.equal(created.status(), 200);
    const strangerLogin = await api.post('/api/auth/login', {
      data: { username: 'visual-queue-stranger', password: 'Synthetic-only-01!' },
    });
    assert.equal(strangerLogin.status(), 200);
    const stranger = { authorization: `Bearer ${(await strangerLogin.json()).token}` };
    assert.equal((await api.get(path, { headers: stranger })).status(), 404);
    const another = await (
      await api.post(chats, { headers, data: { title: 'Other chat' } })
    ).json();
    assert.deepEqual(
      await (await api.get(`${chats}/${another.id}/visual-jobs`, { headers })).json(),
      [],
    );
    await first.close();

    stage = 'restarting fixture with worker';
    await restartWithWorker();
    await expect
      .poll(
        async () => {
          try {
            return (await api.get('/api/heartbeat')).status();
          } catch {
            return 0;
          }
        },
        { timeout: 60_000 },
      )
      .toBe(200);
    stage = 'reopening chat and waiting for screenshot-ready';
    const beforeReopen = turnRequests;
    const reopened = await open();
    await reopened.getByRole('button', { name: title, exact: true }).click();
    await expect(
      reopened.getByText('Visual check: screenshot-ready (not visually verified)'),
    ).toBeVisible({ timeout: 90_000 });
    assert.equal(turnRequests, beforeReopen, 'Reopening chat replayed an assistant turn');
    assert.deepEqual(await (await api.get(path, { headers })).json(), [
      { id: queued.id, status: 'screenshot-ready' },
    ]);
    stage = 'checking board-revision invalidation';
    // Deterministic revision change after render. Neither stale readiness nor pixels are exposed.
    sql(`update board set revision = revision + 1 where board_id =
      (select board_id from analyst_render_job where id = '${queued.id}'::uuid);`);
    await expect(reopened.getByText('Visual check: stale')).toBeVisible({ timeout: 15_000 });
    assert.equal((await api.get(path, { headers: stranger })).status(), 404);
    assert.equal(
      sql(`select status || ':' || (pixels is null) from analyst_render_job
      where id = '${queued.id}'::uuid;`)
        .split('\n')
        .at(-1),
      'stale:true',
    );
    console.log(
      'Ticket 01: real chat queued, tab closed, built server restarted, restricted screenshot-ready, private polling, stale revision denied',
    );
  } catch (error) {
    const ui =
      page && !page.isClosed()
        ? await page
            .locator('body')
            .evaluate(
              body => ({
                composerPresent: !!body.querySelector('textarea[aria-label="Message Assistant"]'),
                sendDisabled:
                  body.querySelector('button[aria-label="Send message"]')
                    ?.matches(':disabled, [aria-disabled="true"]') ?? null,
                busy: body.querySelector('[role="log"]')?.getAttribute('aria-busy') === 'true',
                alerts: body.querySelectorAll('[role="alert"]').length,
                jobs: ['queued', 'rendering', 'screenshot-ready', 'stale', 'failed'].filter(status =>
                  body.querySelector(`[data-visual-job-status="${status}"]`),
                ),
              }),
              undefined,
              { timeout: 1000 },
            )
            .catch(() => null)
        : null;
    console.error('[ticket01-fixture]', JSON.stringify({ stage, network, turnRequests, issues, ui }));
    // Playwright call logs can include raw browser output or request identifiers.
    const failure = error?.name === 'TimeoutError' ? 'timed out' : 'failed';
    throw new Error(`Ticket 01 browser fixture ${failure} while ${stage}; see [ticket01-fixture]`);
  } finally {
    await browser.close();
    await api.dispose();
  }
}
