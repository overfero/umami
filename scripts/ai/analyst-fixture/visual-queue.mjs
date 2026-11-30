// Called only by the disposable built fixture launcher. No interception of application requests,
// no remote provider and no substituted renderer. The launcher owns both server lifetimes.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, expect, request } from '@playwright/test';
import { fixtureSchema } from '../../../src/lib/ai/fixture-database.mjs';
import { readOverlapTurn } from './overlap-turn.mjs';
import { completeDockerFreeEvidence } from './visual-evidence.mjs';

// Must match the self-contained offline Pi provider and the owned fixture seed.
const SYNTHETIC_SITE = 'a11a1a00-0000-4000-8000-000000000001';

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
  if (
    method === 'GET' &&
    /^\/api\/ai\/assistant\/chats\/[0-9a-f-]{36}\/visual-jobs$/i.test(url.pathname)
  )
    return 'poll';
  return null;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const jobStatuses = [
  'queued',
  'rendering',
  'screenshot-ready',
  'inspecting',
  'inspected',
  'inspection-failed',
  'stale',
  'failed',
];

// Compare safe projections only; never use raw response data in an assertion or diagnostic.
function jobSummary(jobs, id) {
  const job = Array.isArray(jobs) ? jobs[0] : null;
  return {
    count: Array.isArray(jobs) ? jobs.length : null,
    status: jobStatuses.includes(job?.status) ? job.status : null,
    idValid: typeof job?.id === 'string' && uuid.test(job.id),
    idMatches: id === undefined || job?.id === id,
    metadataOnly: !!job && Object.keys(job).sort().join(',') === 'id,status',
  };
}

function cacheSummary(response) {
  const directives = (response.headers()['cache-control'] ?? '')
    .toLowerCase()
    .split(',')
    .map(directive => directive.trim());
  return {
    private: directives.includes('private'),
    noStore: directives.includes('no-store'),
    noCache: directives.includes('no-cache'),
    public: directives.includes('public'),
  };
}

export async function testVisualQueue({
  port,
  databaseUrl,
  restartWithWorker,
  startOverlapWorker,
  overlapDirectory,
  dockerFree = false,
  backend = 'Bubblewrap',
  inspect = false,
}) {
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
      {
        input: `set search_path to ${schema};\n${statement}`,
        encoding: 'utf8',
        timeout: 10_000,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    ).trim();
  const chats = '/api/ai/assistant/chats';
  const prompt = dockerFree
    ? 'Build the 12-widget synthetic board for Docker-free visual verification'
    : 'Build a synthetic pageviews board for the visual queue';
  const title = prompt.slice(0, 60);
  let stage = 'starting fixture';
  let failureCheck;
  let page;
  const network = [];
  const apiStatuses = [];
  let turnRequests = 0;
  const issues = { consoleErrors: 0, pageErrors: 0 };
  function record(event, req, status) {
    const route = assistantRequest(req, origin);
    if (!route) return;
    if (event === 'request' && route === 'turn') turnRequests++;
    if (network.length >= 20) network.shift();
    network.push({ event, route, ...(status === undefined ? {} : { status }) });
  }
  function check(label, actual, expected) {
    stage = label;
    failureCheck = { actual, expected };
    assert.deepEqual(actual, expected);
    failureCheck = undefined;
  }
  async function call(label, method, path, expected, options) {
    stage = label;
    failureCheck = { actual: null, expected };
    const response = await api[method](path, { timeout: 10_000, ...options });
    const actual = response.status();
    apiStatuses.push({ label, actual, expected });
    check(label, actual, expected);
    return response;
  }
  async function json(label, response) {
    stage = label;
    return response.json();
  }
  function checkPrivate(label, response) {
    const { noCache, ...actual } = cacheSummary(response);
    // Retain no-cache for diagnosis, but it is not a substitute for no-store.
    stage = label;
    failureCheck = {
      actual: { ...actual, noCache },
      expected: { private: true, noStore: true, public: false },
    };
    assert.deepEqual(actual, failureCheck.expected);
    failureCheck = undefined;
  }
  try {
    // The orchestrator has already challenged the exact initial child before calling us.
    const login = await call('login as fixture owner', 'post', '/api/auth/login', 200, {
      data: { username: 'admin', password: 'umami' },
    });
    const owner = await json('reading owner login JSON', login);
    const loginToken = owner?.token;
    check('owner login token present', typeof loginToken === 'string' && !!loginToken, true);
    const password = await call('change fixture owner password', 'post', '/api/me/password', 200, {
      headers: { authorization: `Bearer ${loginToken}` },
      data: { currentPassword: 'umami', newPassword: 'Synthetic-visual-queue-01!' },
    });
    const token = (await json('reading password-change JSON', password))?.token;
    check('replacement owner token present', typeof token === 'string' && !!token, true);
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
    await message.fill(prompt);
    // Unlike Enter on the textarea, the enabled submit button is gated by history loading.
    await expect(send).toBeEnabled({ timeout: 15_000 });
    stage = 'submitting through the composer';
    const [response] = await Promise.all([
      first.waitForResponse(res => assistantRequest(res.request(), origin) === 'turn', {
        timeout: 15_000,
      }),
      send.click({ timeout: 10_000 }),
    ]);
    check('turn HTTP status', response.status(), 200);
    check(
      'turn uses SSE',
      /^text\/event-stream\b/.test(response.headers()['content-type'] ?? ''),
      true,
    );
    stage = 'reading submitted prompt';
    check(
      'turn sent the fixture prompt',
      response.request().postDataJSON()?.message === prompt,
      true,
    );
    stage = 'waiting for submitted prompt in the timeline';
    await expect(log.getByText(prompt, { exact: true })).toBeVisible({ timeout: 5000 });
    stage = 'waiting for queued status in the timeline';
    await expect(first.getByText('Visual check: queued')).toBeVisible({ timeout: 120_000 });
    stage = 'waiting for the chat stream to end';
    await expect(log).toHaveAttribute('aria-busy', 'false');

    const id = URL.parse(response.url())?.pathname.split('/').at(-2);
    check('originating turn chat ID is a UUID', typeof id === 'string' && uuid.test(id), true);
    const list = await json(
      'reading owner chat history JSON',
      await call('owner chat history status', 'get', chats, 200, { headers }),
    );
    const matches = Array.isArray(list) ? list.filter(chat => chat?.id === id) : [];
    check(
      'originating chat appears once in owner history under its automatic title',
      {
        listIsArray: Array.isArray(list),
        matches: matches.length,
        titleMatches: matches[0]?.title === title,
      },
      { listIsArray: true, matches: 1, titleMatches: true },
    );

    const path = `${chats}/${id}/visual-jobs`;
    const queuedResponse = await call('owner queued poll status', 'get', path, 200, { headers });
    checkPrivate('owner queued poll cache policy', queuedResponse);
    const queued = await json('reading owner queued poll JSON', queuedResponse);
    check('owner queued poll returns one metadata-only job', jobSummary(queued), {
      count: 1,
      status: 'queued',
      idValid: true,
      idMatches: true,
      metadataOnly: true,
    });
    const jobId = queued[0].id;
    checkPrivate(
      'anonymous denial cache policy',
      await call('anonymous poll denied', 'get', path, 401),
    );

    const username = 'visual-queue-stranger';
    const strangerPassword = 'Synthetic-only-01!';
    const created = await json(
      'reading stranger creation JSON',
      await call('create stranger account', 'post', '/api/users', 200, {
        headers,
        data: { username, password: strangerPassword, role: 'user' },
      }),
    );
    const strangerLogin = await json(
      'reading stranger login JSON',
      await call('login as stranger', 'post', '/api/auth/login', 200, {
        data: { username, password: strangerPassword },
      }),
    );
    check(
      'stranger session binds to the created non-admin',
      {
        accountMatches: typeof created?.id === 'string' && strangerLogin?.user?.id === created.id,
        roleMatches: strangerLogin?.user?.role === 'user',
        tokenPresent: typeof strangerLogin?.token === 'string' && !!strangerLogin.token,
      },
      { accountMatches: true, roleMatches: true, tokenPresent: true },
    );
    const stranger = { authorization: `Bearer ${strangerLogin.token}` };
    checkPrivate(
      'foreign chat denial cache policy',
      await call('foreign chat poll denied', 'get', path, 404, { headers: stranger }),
    );

    const another = await json(
      'reading other chat JSON',
      await call('create other owned chat', 'post', chats, 200, {
        headers,
        data: { title: 'Other chat' },
      }),
    );
    check(
      'other chat has a distinct UUID',
      typeof another?.id === 'string' && uuid.test(another.id) && another.id !== id,
      true,
    );
    const otherPoll = await call(
      'other owned chat poll status',
      'get',
      `${chats}/${another.id}/visual-jobs`,
      200,
      { headers },
    );
    checkPrivate('other owned chat poll cache policy', otherPoll);
    const otherJobs = await json('reading other owned chat poll JSON', otherPoll);
    check(
      'other owned chat contains no jobs',
      Array.isArray(otherJobs) ? otherJobs.length : null,
      0,
    );
    let overlap;
    if (startOverlapWorker && overlapDirectory) {
      stage = 'queueing same-user and independent-user fixture requests';
      const credentials = { username: 'visual-overlap-admin', password: 'Synthetic-overlap-04!' };
      await call('create independent synthetic owner', 'post', '/api/users', 200, {
        headers,
        data: { ...credentials, role: 'admin' },
      });
      const login = await json(
        'independent synthetic login',
        await call('login independent owner', 'post', '/api/auth/login', 200, {
          data: credentials,
        }),
      );
      check('independent token present', typeof login?.token === 'string' && !!login.token, true);
      const independentHeaders = { authorization: `Bearer ${login.token}` };
      check(
        'distinct authenticated overlap principals',
        [owner?.user?.id, login?.user?.id].every(
          value => typeof value === 'string' && uuid.test(value),
        ) && owner.user.id !== login.user.id,
        true,
      );
      // Analyst discovery lists owned and team-member websites, even for instance admins.
      // Give both principals team access to the exact seeded website in this owned namespace.
      stage = 'granting team access to the seeded site in the owned fixture';
      const team = randomUUID();
      const granted =
        sql(`BEGIN;
        INSERT INTO team (team_id, name) VALUES ('${team}'::uuid, 'Synthetic visual overlap');
        INSERT INTO team_user (team_user_id, team_id, user_id, role) VALUES
          ('${randomUUID()}'::uuid, '${team}'::uuid, '${owner.user.id}'::uuid, 'team-owner'),
          ('${randomUUID()}'::uuid, '${team}'::uuid, '${login.user.id}'::uuid, 'team-member');
        WITH moved AS (
          UPDATE website SET user_id = NULL, team_id = '${team}'::uuid
          WHERE website_id = '${SYNTHETIC_SITE}'::uuid AND user_id = '${owner.user.id}'::uuid
            AND team_id IS NULL AND domain = 'synthetic.invalid'
          RETURNING 1
        ) SELECT count(*) FROM moved;
        COMMIT;`)
          .split('\n')
          .at(-2) === '1';
      check('exactly one synthetic site granted to the team', granted, true);
      for (const [principal, authority] of [
        ['same user', headers],
        ['independent user', independentHeaders],
      ]) {
        const list = await json(
          `read website visibility for ${principal}`,
          await call(
            `list discoverable websites for ${principal}`,
            'get',
            '/api/websites?includeTeams=true',
            200,
            { headers: authority },
          ),
        );
        check(
          `seeded website discoverable for ${principal}`,
          Array.isArray(list?.data) && list.data.some(site => site?.id === SYNTHETIC_SITE),
          true,
        );
        await call(
          `authorize direct seeded website read for ${principal}`,
          'get',
          `/api/websites/${SYNTHETIC_SITE}`,
          200,
          { headers: authority },
        );
      }
      const enqueue = async (principal, authority, chatId) => {
        stage = `consume overlap turn SSE for ${principal}`;
        const res = await fetch(`${origin}${chats}/${chatId}/turn`, {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          signal: AbortSignal.timeout(120_000),
          headers: {
            ...authority,
            accept: 'text/event-stream',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ message: prompt }),
        });
        if (res.status !== 200) await res.body?.cancel().catch(() => undefined);
        check(`overlap turn HTTP status for ${principal}`, res.status, 200);
        const turn = await readOverlapTurn(res, chatId);
        // Never put job IDs, provider text, request headers or tool payloads into diagnostics.
        check(
          `completed overlap turn queued work for ${principal}`,
          turn.ok ? { ok: true } : turn,
          { ok: true },
        );
        const poll = await call(
          `poll overlap chat for ${principal}`,
          'get',
          `${chats}/${chatId}/visual-jobs`,
          200,
          { headers: authority },
        );
        checkPrivate(`overlap poll cache policy for ${principal}`, poll);
        const jobs = await json(`read overlap queue for ${principal}`, poll);
        check(`one matching queued overlap job for ${principal}`, jobSummary(jobs, turn.jobId), {
          count: 1,
          status: 'queued',
          idValid: true,
          idMatches: true,
          metadataOnly: true,
        });
        return { job: jobs[0].id, chatId, headers: authority };
      };
      const sameChat = await json(
        'new same-owner chat',
        await call('create same-user overlap chat', 'post', chats, 200, {
          headers,
          data: { title: 'Same-owner overlap fixture' },
        }),
      );
      const otherChat = await json(
        'new independent chat',
        await call('create independent overlap chat', 'post', chats, 200, {
          headers: independentHeaders,
          data: { title: 'Independent overlap fixture' },
        }),
      );
      check(
        'overlap chat IDs valid',
        uuid.test(sameChat?.id ?? '') && uuid.test(otherChat?.id ?? ''),
        true,
      );
      overlap = {
        same: await enqueue('same user', headers, sameChat.id),
        independent: await enqueue('independent user', independentHeaders, otherChat.id),
      };
      const scope = sql(`SELECT
          (first.user_id = same.user_id AND first.user_id <> independent.user_id)::text || ':' ||
          (first.chat_id <> same.chat_id AND first.board_id <> same.board_id)::text
        FROM analyst_render_job first, analyst_render_job same, analyst_render_job independent
        WHERE first.id = '${jobId}'::uuid AND same.id = '${overlap.same.job}'::uuid
          AND independent.id = '${overlap.independent.job}'::uuid;`)
        .split('\n')
        .at(-1);
      check(
        'overlap jobs bind two users and distinct same-user chats and boards',
        scope === 'true:true',
        true,
      );
      for (const job of [jobId, overlap.independent.job])
        writeFileSync(join(overlapDirectory, `${job}.hold`), '', { mode: 0o600 });
    }
    stage = 'closing originating chat tab';
    await first.close();

    stage = 'restarting fixture with worker';
    if (overlap) {
      // Start both replicas concurrently: the private canvas gates are bounded and both
      // workers must reach their gates before either is allowed to proceed.
      // If one startup fails, let the other finish its bounded readiness check before
      // unwinding so the caller's cleanup cannot race a still-pending spawn.
      const started = await Promise.allSettled([restartWithWorker(), startOverlapWorker()]);
      check(
        'both worker invocations passed private readiness',
        started.every(result => result.status === 'fulfilled'),
        true,
      );
      const jobs = [jobId, overlap.independent.job];
      const at = (job, phase) => join(overlapDirectory, `${job}.${phase}`);
      const arrived = phase =>
        expect
          .poll(() => jobs.every(job => existsSync(at(job, phase))), { timeout: 14_000 })
          .toBe(true);
      // Fixed order: first user, second user, then the first user's second request.
      const statuses = () =>
        sql(`select string_agg(j.status, ':' order by requested.ordinality)
        from unnest(ARRAY['${jobs[0]}'::uuid, '${jobs[1]}'::uuid, '${overlap.same.job}'::uuid])
        with ordinality requested(id, ordinality) join analyst_render_job j on j.id = requested.id;`)
          .split('\n')
          .at(-1)
          ?.split(':');
      const release = phase => {
        for (const job of jobs) writeFileSync(at(job, `${phase}.release`), '', { mode: 0o600 });
      };
      stage = 'wait for two native replicas at the private canvas gates';
      try {
        await arrived('canvas');
        const pids = jobs.map(job => readFileSync(at(job, 'canvas'), 'utf8'));
        check(
          'different app processes handle distinct users',
          pids.every(pid => /^[1-9]\d*$/.test(pid)) && new Set(pids).size === 2,
          true,
        );
        check('two distinct users rendering; same user queued', statuses(), [
          'rendering',
          'rendering',
          'queued',
        ]);
        release('canvas');
        stage = 'wait for both native cleanup acknowledgments';
        await arrived('cleanup');
        check('same user still waiting before handoff', statuses(), [
          'rendering',
          'rendering',
          'queued',
        ]);
      } finally {
        release('canvas');
        release('cleanup');
      }
      stage = 'wait for both additional jobs to complete';
      await expect
        .poll(statuses, { timeout: 90_000 })
        .toEqual(['inspected', 'inspected', 'inspected']);
      for (const entry of [overlap.same, overlap.independent]) {
        const detail = await json(
          'read additional originating chat',
          await call(
            'additional originating chat history',
            'get',
            `${chats}/${entry.chatId}`,
            200,
            { headers: entry.headers },
          ),
        );
        check(
          'single additional result in its own chat',
          (detail?.messages ?? []).filter(
            message => message?.id === entry.job && message.role === 'assistant',
          ).length,
          1,
        );
      }
      console.log(
        'Ticket 04: two native replicas rendered different users concurrently; same-user request waited through cleanup and all inspections persisted',
      );
    } else await restartWithWorker();
    // The Docker fixture repairs its draft; the 12-widget lane inspects its initial revision.
    const revision = dockerFree ? 1 : 2;
    const resultText = `Visual inspection of board revision ${revision} reported no issues in the captured screenshots.`;
    const resultSummary = body => {
      const matches = (Array.isArray(body?.messages) ? body.messages : []).filter(
        message => message?.id === jobId,
      );
      return {
        count: matches.length,
        expectedResult: Boolean(
          matches[0]?.role === 'assistant' && matches[0]?.parts?.[0]?.text?.startsWith(resultText),
        ),
      };
    };
    if (inspect) {
      // Do not open a chat, request chat history, or poll visual jobs until the worker has
      // finished. The owned DB is used here only as a barrier; acceptance is through chat.
      stage = 'waiting for automatic inspection with the tab closed';
      await expect
        .poll(
          () =>
            sql(`select status from analyst_render_job where id = '${jobId}'::uuid;`)
              .split('\n')
              .at(-1),
          { timeout: 90_000 },
        )
        .toBe('inspected');
      check('no additional turn while the tab is closed', turnRequests, 1);
      const original = await call(
        'originating chat history contains durable result',
        'get',
        `${chats}/${id}`,
        200,
        { headers },
      );
      checkPrivate('originating chat cache policy', original);
      check('one persisted fixture result', resultSummary(await original.json()), {
        count: 1,
        expectedResult: true,
      });
      const unrelated = await call(
        'unrelated chat history unchanged',
        'get',
        `${chats}/${another.id}`,
        200,
        { headers },
      );
      check('no result in unrelated chat', resultSummary(await unrelated.json()).count, 0);
      checkPrivate(
        'foreign chat history denial cache policy',
        await call('foreign chat cannot read result', 'get', `${chats}/${id}`, 404, {
          headers: stranger,
        }),
      );
      checkPrivate(
        'anonymous chat history denial cache policy',
        await call('anonymous caller cannot read result', 'get', `${chats}/${id}`, 401),
      );
    }
    // Overlap turns deliberately reuse the same prompt, so their automatic titles collide.
    // Give the originating chat a unique label using its verified ID, then reopen it in the UI.
    stage = 'labeling the originating chat for history selection';
    const historyTitle = `Originating visual fixture ${id}`;
    await call('label originating chat', 'patch', `${chats}/${id}`, 200, {
      headers,
      data: { title: historyTitle },
    });
    stage = 'reopening the originating chat from history';
    const beforeReopen = turnRequests;
    const reopened = await open();
    await reopened.getByRole('button', { name: historyTitle, exact: true }).click({ timeout: 15_000 });
    stage = inspect
      ? 'waiting for the durable inspection message'
      : 'waiting for screenshot-ready in the reopened chat';
    if (inspect) {
      await expect(
        reopened.getByRole('log', { name: 'Messages' }).getByText(resultText, { exact: false }),
      ).toHaveCount(1, { timeout: 15_000 });
    }
    await expect(
      reopened.getByText(
        inspect
          ? 'Visual check: inspected'
          : 'Visual check: screenshot-ready (not visually verified)',
      ),
    ).toBeVisible({ timeout: 90_000 });
    check('reopening the chat sends no new turn', turnRequests - beforeReopen, 0);
    const ready = await call('owner ready poll status', 'get', path, 200, { headers });
    checkPrivate('owner ready poll cache policy', ready);
    const readyJobs = await json('reading owner ready poll JSON', ready);
    check('owner ready poll returns the original metadata-only job', jobSummary(readyJobs, jobId), {
      count: 1,
      status: inspect ? 'inspected' : 'screenshot-ready',
      idValid: true,
      idMatches: true,
      metadataOnly: true,
    });
    if (inspect) {
      const cleanup =
        sql(`select (pixels is null)::text || ':' || (inspection_result is not null)::text
        from analyst_render_job where id = '${jobId}'::uuid;`)
          .split('\n')
          .at(-1);
      check(
        'completed inspection already discarded pixels and retained only evidence',
        cleanup,
        'true:true',
      );
    }
    if (dockerFree) {
      stage = 'checking settled 12-widget inspection evidence without reading pixels';
      const evidence = sql(`select jsonb_build_object(
        'receipt', inspection_result->'receipt', 'observations', inspection_result->'observations',
        'dispatched', inspection_dispatched, 'attempts', inspection_attempts,
        'pixelsCleared', pixels is null, 'rawReceiptCleared', receipt is null
      ) from analyst_render_job where id = '${jobId}'::uuid and chat_id = '${id}'::uuid;`)
        .split('\n')
        .at(-1);
      check(
        'exact 12-widget coverage and complete settled observations',
        completeDockerFreeEvidence(evidence),
        true,
      );
    }
    stage = 'changing the saved board revision';
    // Deterministic revision change after render. Neither stale readiness nor pixels are exposed.
    const changed = sql(`with changed as (
      update board set revision = revision + 1 where board_id =
        (select board_id from analyst_render_job where id = '${jobId}'::uuid)
      returning 1
    ) select count(*) from changed;`)
      .split('\n')
      .at(-1);
    check(
      'board revision update affects one row',
      /^\d{1,8}$/.test(changed ?? '') ? Number(changed) : null,
      1,
    );
    stage = 'waiting for stale status in the originating chat';
    await expect(reopened.getByText('Visual check: stale')).toBeVisible({ timeout: 15_000 });
    const stale = await call('owner stale poll status', 'get', path, 200, { headers });
    checkPrivate('owner stale poll cache policy', stale);
    const staleJobs = await json('reading owner stale poll JSON', stale);
    check('owner stale poll returns the original metadata-only job', jobSummary(staleJobs, jobId), {
      count: 1,
      status: 'stale',
      idValid: true,
      idMatches: true,
      metadataOnly: true,
    });
    await call('foreign chat poll still denied after invalidation', 'get', path, 404, {
      headers: stranger,
    });
    stage = 'reading the stale database row without pixels';
    const row = sql(`select status || ':' || (pixels is null)::text from analyst_render_job
      where id = '${jobId}'::uuid;`)
      .split('\n')
      .at(-1);
    const [status, pixelsCleared] = row?.split(':') ?? [];
    check(
      'database records stale and has purged pixels',
      {
        status: jobStatuses.includes(status) ? status : null,
        pixelsCleared: pixelsCleared === 'true',
      },
      { status: 'stale', pixelsCleared: true },
    );
    console.log(
      dockerFree
        ? `Ticket 04: real ${backend} render, complete 12-widget controlled inspection, one durable originating chat result, stale revision denied`
        : inspect
          ? 'Ticket 02: real restricted render, controlled vision, one durable originating chat result with tab closed, stale revision denied'
          : 'Ticket 01: real chat queued, tab closed, built server restarted, restricted screenshot-ready, private polling, stale revision denied',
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
                  body
                    .querySelector('button[aria-label="Send message"]')
                    ?.matches(':disabled, [aria-disabled="true"]') ?? null,
                busy: body.querySelector('[role="log"]')?.getAttribute('aria-busy') === 'true',
                alerts: body.querySelectorAll('[role="alert"]').length,
                jobs: Array.from(body.querySelectorAll('[data-visual-job-status]'), element =>
                  element.getAttribute('data-visual-job-status'),
                ),
              }),
              undefined,
              { timeout: 1000 },
            )
            .catch(() => null)
        : null;
    console.error(
      '[visual-queue-fixture]',
      JSON.stringify({ stage, failureCheck, apiStatuses, network, turnRequests, issues, ui }),
    );
    // Playwright call logs can include raw browser output or request identifiers.
    const failure = error?.name === 'TimeoutError' ? 'timed out' : 'failed';
    throw new Error(
      `Visual queue browser fixture ${failure} while ${stage}; see [visual-queue-fixture]`,
    );
  } finally {
    await browser.close();
    await api.dispose();
  }
}
