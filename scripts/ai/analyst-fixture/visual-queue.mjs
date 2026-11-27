// Called only by the disposable built fixture launcher. No interception of application requests,
// no remote provider and no substituted renderer. The launcher owns both server lifetimes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { chromium, expect, request } from '@playwright/test';
import { fixtureSchema } from '../../../src/lib/ai/fixture-database.mjs';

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
      await tab.goto(`${origin}/assistant`);
      return tab;
    };
    const first = await open();
    const message = first.getByRole('textbox', { name: 'Message Assistant' });
    await message.fill(title);
    await message.press('Enter');
    await expect(first.getByText('Visual check: queued')).toBeVisible({ timeout: 120_000 });
    await expect(first.getByRole('log')).toHaveAttribute('aria-busy', 'false');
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
    const reopened = await open();
    const turnsAfterRestart = [];
    reopened.on('request', req => {
      if (req.url().endsWith('/turn')) turnsAfterRestart.push(req.url());
    });
    await reopened.getByRole('button', { name: title, exact: true }).click();
    await expect(
      reopened.getByText('Visual check: screenshot-ready (not visually verified)'),
    ).toBeVisible({ timeout: 90_000 });
    assert.deepEqual(turnsAfterRestart, []);
    assert.deepEqual(await (await api.get(path, { headers })).json(), [
      { id: queued.id, status: 'screenshot-ready' },
    ]);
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
  } finally {
    await browser.close();
    await api.dispose();
  }
}
