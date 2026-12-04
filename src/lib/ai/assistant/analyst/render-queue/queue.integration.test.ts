// @vitest-environment node
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { fixtureSchema } from '@/lib/ai/fixture-database.mjs';
import type { VisionProvider } from './inspection-provider';

const enabled = process.env.ANALYST_QUEUE_DB_TEST === '1';
let prisma: typeof import('@/lib/prisma').default;
let queue: typeof import('./store');
let service: typeof import('./service');
let authority: typeof import('./authority');
let ensureTask: typeof import('../task').ensureTask;
let createChat: typeof import('../../store').store.create;
const userId = randomUUID();
const other = randomUUID();
const third = randomUUID();
const boards = new Map<string, string>();
const testChats = new Map<string, string | null>();
let analysisId: string;
let site: string;

beforeAll(async () => {
  if (!enabled) return;
  const schema = fixtureSchema(process.env.DATABASE_URL);
  expect(schema).toMatch(/^analyst_fixture_[a-f0-9]{24}$/);
  expect(process.env.DATABASE_REPLICA_URL).toBeUndefined();
  expect(process.env.CLICKHOUSE_URL).toBeUndefined();
  expect(process.env.REDIS_URL).toBeUndefined();
  expect(process.env.PGOPTIONS).toBe(`-c search_path=${schema}`);
  process.env.AI_ANALYST_ENABLED = 'true';
  process.env.AI_ANALYST_RENDER_QUEUE_ENABLED = 'true';
  process.env.AI_ANALYST_VERIFIER_ENABLED = 'true';
  prisma = (await import('@/lib/prisma')).default;
  const engine = await prisma.client.$queryRaw<{ engine: string; namespace: string }[]>`
    SELECT (SELECT owner FROM public.ai_synthetic_owner) AS engine,
      obj_description(${schema}::regnamespace) AS namespace`;
  expect(engine).toEqual([
    { engine: 'umami-ai-synthetic-r3', namespace: 'umami-analyst-fixture-r1' },
  ]);
  queue = await import('./store');
  service = await import('./service');
  authority = await import('./authority');
  ({ ensureTask } = await import('../task'));
  ({ create: createChat } = (await import('../../store')).store);
  await prisma.client.user.createMany({
    data: [userId, other, third].map(id => ({
      id,
      username: `queue-${id}`,
      role: 'user',
      password: 'not-a-login',
    })),
  });
  ({ analysisId, site } = await createBoard(userId));
  await createBoard(other);
  await createBoard(third);
}, 20_000);

async function createBoard(userId: string) {
  const site = randomUUID();
  const analysisId = randomUUID();
  const boardId = randomUUID();
  await prisma.client.website.create({
    data: { id: site, name: 'Offline', userId, domain: 'synthetic.invalid' },
  });
  const { hashDefinition, normalizeDefinition } = await import('@/lib/analyst/definition');
  const definition = normalizeDefinition({
    schemaVersion: 1,
    source: { websiteId: site },
    operation: 'totals',
    metric: 'pageviews',
    datePolicy: { type: 'fixed', startAt: Date.UTC(2026, 9, 1), endAt: Date.UTC(2026, 9, 15) },
    timezone: 'UTC',
    semanticBinding: {
      label: 'Pageviews',
      unit: 'pageviews',
      population: 'Synthetic visitors',
      meaningSource: 'observed_only',
    },
  });
  const definitionHash = hashDefinition(definition);
  await prisma.client.savedAnalysis.create({
    data: {
      id: analysisId,
      userId,
      name: 'Synthetic',
      revision: 1,
      status: 'draft',
      schemaVersion: 1,
      definition: definition as any,
      definitionHash,
    },
  });
  await prisma.client.board.create({
    data: {
      id: boardId,
      userId,
      type: 'mixed',
      name: 'Synthetic',
      description: '',
      parameters: {
        rows: [
          {
            id: 'r1',
            columns: [
              {
                id: 'w1',
                component: {
                  type: 'AnalysisWidget',
                  props: { analysisId, visualization: 'table' },
                },
              },
            ],
          },
        ],
      },
    },
  });
  boards.set(userId, boardId);
  return { analysisId, site };
}

afterEach(async () => {
  if (!testChats.size) return;
  // Workers have stopped. Delete only this case's chats (which cascade to retained jobs)
  // and any detached slots left by a failed assertion. Never touch the browser fixture's rows.
  const jobIds = [...testChats.values()].filter((id): id is string => id !== null);
  const { Prisma } = await import('@/generated/prisma/client');
  await prisma.client.$transaction([
    prisma.client.aiChat.deleteMany({ where: { id: { in: [...testChats.keys()] } } }),
    ...jobIds.map(id =>
      prisma.client.$executeRaw(
        Prisma.sql`DELETE FROM analyst_render_slot WHERE job_id = ${id}::uuid`,
      ),
    ),
  ]);
  testChats.clear();
});

afterAll(async () => {
  if (prisma) await prisma.client.$disconnect();
  // Namespace is exclusively owned and dropped by the fixture launcher, not this test.
});

async function submit(principal = userId, assistantDelivery = false, browserCapture = false) {
  const chat = await createChat(principal, 'Queue integration');
  testChats.set(chat.id, null);
  const task = await ensureTask(principal, chat.id, 'Render');
  const signal = new AbortController().signal;
  const boardId = boards.get(principal);
  expect(boardId).toBeDefined();
  const target = await authority.captureRenderTarget(principal, boardId!, signal);
  expect(target).not.toBeNull();
  const id = await queue.enqueueRender(
    { chatId: chat.id, userId: principal, taskId: task.id },
    target!,
    signal,
    { assistantDelivery, browserCapture },
  );
  testChats.set(chat.id, id);
  expect(id).not.toBeNull();
  return { id: id!, chatId: chat.id, signal };
}

test.skipIf(!enabled)(
  'browser jobs are claimed only by their owner and deliver once through the shared queue',
  async () => {
    const { id, chatId, signal } = await submit(userId, true, true);
    expect(await queue.claimRender()).toBeNull();
    expect(await queue.claimRender({ browserJob: { userId: other, chatId, id } })).toBeNull();
    const job = (await queue.claimRender({ browserJob: { userId, chatId, id } }))!;
    expect(job.id).toBe(id);
    expect(await queue.currentBrowserClaim(other, chatId, id)).toBeNull();
    expect(await queue.currentBrowserClaim(userId, chatId, id)).toEqual(job);
    const result = syntheticEvidence(job);
    await queue.finishRender(job, {
      ...result,
      evidence: { ...result.evidence, source: 'user_browser' },
    });
    expect(await queue.currentBrowserClaim(userId, chatId, id)).toBeNull();
    const evidence = await service.deliverAssistantRender(userId, chatId, id, signal);
    expect(evidence?.source).toBe('user_browser');
    expect(evidence?.images).toHaveLength(2);
    expect(await service.deliverAssistantRender(userId, chatId, id, signal)).toBeNull();
    await evidence?.release(true);
  },
);

type Lease = import('./store').RenderLease;

function worker(platformManaged = false) {
  const child = fork(new URL('./queue-worker.fixture.ts', import.meta.url), [], {
    execArgv: ['--import', 'tsx'],
    serialization: 'advanced',
    env: {
      PATH: process.env.PATH,
      HOME: '/tmp',
      NODE_ENV: 'test',
      ANALYST_QUEUE_DB_TEST: '1',
      DATABASE_URL: process.env.DATABASE_URL,
      PGOPTIONS: process.env.PGOPTIONS,
    },
  });
  const next = async (event: 'message' | 'exit') =>
    (await once(child, event, { signal: AbortSignal.timeout(6000) }))[0];
  const ready = next('message').then(message => expect(message).toBe('ready'));
  async function send(message: string) {
    await ready;
    const response = next('message');
    child.send(message);
    const reply = await response;
    if (reply.error) throw new Error(reply.error);
    return reply;
  }
  return {
    async claim(): Promise<Lease | null> {
      return (await send(platformManaged ? 'claim-platform' : 'claim')).job;
    },
    async stop() {
      await ready.catch(() => undefined);
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = next('exit');
      child.kill('SIGKILL');
      await exited;
    },
  };
}

test.skipIf(!enabled)(
  'admits independent principals across replicas but keeps the same user waiting through handoff',
  async () => {
    const first = await submit();
    const same = await submit();
    const second = await submit(other);
    const waiting = await submit(third);
    const workers = [worker(), worker(), worker()];
    try {
      const claims = await Promise.all(workers.map(w => w.claim()));
      expect(claims.map(job => job?.id).sort()).toEqual([first.id, second.id, waiting.id].sort());
      const blocked = workers[0];
      const otherLease = claims.find(job => job?.id === second.id)!;

      const rendered = claims.find(job => job?.id === first.id)!;
      expect(await blocked.claim()).toBeNull();
      expect(await queue.finishRender(rendered, syntheticEvidence(rendered))).toBe(1);
      expect(await blocked.claim()).toBeNull();
      const inspection = await import('./inspection-store');
      const inspect = await inspection.claimInspection();
      expect(inspect?.id).toBe(first.id);
      expect(await blocked.claim()).toBeNull();
      const { runQueuedInspection } = await import('./inspection-worker');
      await runQueuedInspection(inspect!, first.signal, async () => ({
        allowed: async () => true,
        inspect: syntheticReply,
      }));
      const next = await blocked.claim();
      expect(next?.id).toBe(same.id);
      expect(await queue.finishRender(next!, { status: 'failed' })).toBe(1);
      await queue.finishRender(claims.find(job => job?.id === waiting.id)!, { status: 'failed' });
      expect(await queue.finishRender(otherLease, { status: 'failed' })).toBe(1);
    } finally {
      await Promise.all(workers.map(w => w.stop()));
    }
  },
  30_000,
);

async function expireAttempt(id: string) {
  // Failure injection only: simulate the database clock crossing the fixed lease deadline.
  const { Prisma } = await import('@/generated/prisma/client');
  await prisma.client.$transaction([
    prisma.client.$executeRaw(Prisma.sql`
      UPDATE analyst_render_job SET lease_until = clock_timestamp() - interval '1 second' WHERE id = ${id}::uuid`),
    prisma.client.$executeRaw(Prisma.sql`
      UPDATE analyst_render_slot SET lease_until = clock_timestamp() - interval '1 second' WHERE job_id = ${id}::uuid`),
  ]);
}

test.skipIf(!enabled)(
  'strict mode retains the user slot after process death, then fences the old owner on recovery',
  async () => {
    const first = await submit();
    const waiting = await submit();
    const dead = worker();
    const survivor = worker();
    try {
      const lost = await dead.claim();
      expect(lost?.id).toBe(first.id);
      await dead.stop();
      expect(await survivor.claim()).toBeNull();
      await expireAttempt(first.id);
      const retry = await survivor.claim();
      expect(retry?.id).toBe(first.id);
      expect(retry?.token).not.toBe(lost?.token);
      expect(await queue.ownsLease(lost!)).toBe(false);
      expect(await queue.finishRender(lost!, syntheticEvidence(lost!))).toBe(0);
      expect(await survivor.claim()).toBeNull();
      await expireAttempt(first.id);
      const next = await survivor.claim();
      expect(next?.id).toBe(waiting.id);
      expect(await queue.finishRender(retry!, { status: 'failed' })).toBe(0);
      expect(await queue.finishRender(next!, { status: 'failed' })).toBe(1);
      expect(await service.chatVisualJobs(userId, first.chatId, first.signal)).toEqual([
        { id: first.id, status: 'failed' },
      ]);
    } finally {
      await Promise.all([dead.stop(), survivor.stop()]);
    }
  },
  30_000,
);

test.skipIf(!enabled)(
  'an expired, deleted platform claim still excludes its user after replica death, but not other users',
  async () => {
    const first = await submit();
    const same = await submit();
    const independent = await submit(other);
    const lost = worker(true);
    const healthy = worker();
    try {
      const claim = await lost.claim();
      expect(claim?.id).toBe(first.id);
      await lost.stop(); // Before any cleanup error or success can be reported.
      await expireAttempt(first.id);
      expect((await healthy.claim())?.id).toBe(independent.id);
      await prisma.client.aiChat.delete({ where: { id: first.chatId } });
      expect(await healthy.claim()).toBeNull();
      const { Prisma } = await import('@/generated/prisma/client');
      // Simulate exact-token operator release AFTER external teardown confirmation.
      expect(
        await prisma.client.$executeRaw(Prisma.sql`DELETE FROM analyst_render_slot
        WHERE job_id = ${first.id}::uuid AND user_id = ${claim!.userId}::uuid
          AND lease_token = ${claim!.token}::uuid AND phase = 'render'
          AND cleanup_required AND lease_until <= clock_timestamp()`),
      ).toBe(1);
      expect((await healthy.claim())?.id).toBe(same.id);
    } finally {
      await Promise.all([lost.stop(), healthy.stop()]);
    }
  },
  20_000,
);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

test.skipIf(!enabled)(
  'holds capacity through restricted cleanup and fences the user after an unconfirmed cleanup',
  async () => {
    const first = await submit();
    const cleaning = deferred();
    const releaseCleanup = deferred();
    const shutdown = new AbortController();
    const { createDockerLauncher, isFencedLauncher } = await import(
      '@/lib/analyst-verifier/launcher.mjs'
    );
    const { createVerifierPort } = await import('@/lib/analyst-verifier/port.mjs');
    const { prepareVerifierWidgets } = await import('../deps');
    type CreateVerifier = typeof import('../deps').restrictedVerifier;
    let confirmCleanup = true;
    // Only the Docker CLI is replaced. Use real saved query preparation, the restricted dispatcher's
    // cleanup contract, and real PostgreSQL admission. Keep the daemon's absence check pending.
    const fakeDocker = (_cmd: string, [command]: string[]) => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
      });
      const close = (code: number | null) => {
        proc.emit('exit', code);
        proc.emit('close', code);
      };
      if (command === 'run') {
        const input = createInterface({ input: proc.stdin });
        input.once('line', () => proc.stdout.write('{"type":"failure","code":"browser_errors"}\n'));
        proc.once('close', () => input.close());
      } else if (command === 'ps') {
        cleaning.resolve();
        void releaseCleanup.promise.then(() => close(confirmCleanup ? 0 : 1));
      } else {
        setImmediate(() => close(0));
      }
      return Object.assign(proc, { kill: () => close(null) });
    };
    const launcher = createDockerLauncher({ spawn: fakeDocker as any });
    const createVerifier: CreateVerifier = (authorize, background) =>
      createVerifierPort({
        enabled: true,
        launcher,
        authorize,
        prepare: (scope, expected, signal) =>
          prepareVerifierWidgets(scope, expected, signal, authorize, background),
      }) as ReturnType<CreateVerifier>;
    const replica = worker();
    let run: ReturnType<typeof import('./worker').runQueuedRender> | undefined;
    try {
      const job = await queue.claimRender();
      expect(job?.id).toBe(first.id);
      const waiting = await submit();
      // The active principal cannot use a second slot.
      // Warm the competing worker's connection before the launcher's cleanup deadline starts.
      expect(await replica.claim()).toBeNull();
      const { runQueuedRender } = await import('./worker');
      run = runQueuedRender(job!, shutdown.signal, createVerifier);
      await Promise.race([
        cleaning.promise,
        run.then(() => {
          throw new Error('Render ended before restricted cleanup');
        }),
      ]);
      expect(await replica.claim()).toBeNull();
      const { claimInspection } = await import('./inspection-store');
      expect(await claimInspection()).toBeNull();
      await prisma.client.aiChat.delete({ where: { id: first.chatId } });
      await queue.maintainInspectionQueue();
      expect(await replica.claim()).toBeNull();
      releaseCleanup.resolve();
      await run;
      const next = await replica.claim();
      expect(next?.id).toBe(waiting.id);

      // On the next attempt the daemon cannot prove absence. Ending the worker iteration or
      // expiring its lease is not permission to free this user's slot.
      confirmCleanup = false;
      run = runQueuedRender(next!, shutdown.signal, createVerifier);
      await expect(run).rejects.toThrow('worker_cleanup_failed');
      expect(isFencedLauncher(launcher)).toBe(true);
      expect(() => launcher.launch()).toThrow('worker_cleanup_failed');
      const sameUser = await submit();
      const secondUser = await submit(other);
      const thirdUser = await submit(third);
      const active = await replica.claim();
      expect(active?.id).toBe(secondUser.id);
      const thirdLease = await queue.claimRender();
      expect(thirdLease?.id).toBe(thirdUser.id);
      expect(await queue.claimRender()).toBeNull();
      await expireAttempt(next!.id);
      expect(await queue.claimRender()).toBeNull();
      const { Prisma } = await import('@/generated/prisma/client');
      // Simulate independent operator teardown of this exact attempt.
      expect(
        await prisma.client.$executeRaw(Prisma.sql`DELETE FROM analyst_render_slot
        WHERE job_id = ${next!.id}::uuid AND user_id = ${next!.userId}::uuid
          AND lease_token = ${next!.token}::uuid AND phase = 'render'
          AND cleanup_required AND lease_until <= clock_timestamp()`),
      ).toBe(1);
      // Cleanup failure is terminal for the original job; recovery only releases its fence.
      for (const expected of [sameUser]) {
        const claimed = await queue.claimRender();
        expect(claimed?.id).toBe(expected.id);
        expect(await queue.finishRender(claimed!, { status: 'failed' })).toBe(1);
      }
      expect(await queue.finishRender(active!, { status: 'failed' })).toBe(1);
      expect(await queue.finishRender(thirdLease!, { status: 'failed' })).toBe(1);
    } finally {
      releaseCleanup.resolve();
      shutdown.abort();
      await run?.catch(() => undefined);
      await replica.stop();
    }
  },
  30_000,
);

function syntheticEvidence(job: Lease) {
  const chunk = (name: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const content = Buffer.concat([Buffer.from(name), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(content));
    return Buffer.concat([size, content, crc]);
  };
  const png = (width: number, height: number) => {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    return Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', ihdr),
      chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  };
  const viewports = [
    { width: 1440, height: 1000 },
    { width: 390, height: 844 },
  ];
  const images = viewports.map(({ width, height }) => png(width, height));
  const widgets = job.expectedWidgets.map(widget => ({
    ...widget,
    state: 'rendered' as const,
    executionId: randomUUID(),
  }));
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const evidence: import('./store').RenderEvidence = {
    lengths: images.map(bytes => bytes.length),
    receipt: {
      status: 'rendered_not_inspected',
      boardId: job.boardId,
      boardRevision: job.boardRevision,
      analysisRevisions: job.analysisRevisions,
      completedAt: new Date().toISOString(),
      errors: [],
      views: viewports.map((viewport, index) => ({
        viewport,
        offset: 0,
        hash: hash(images[index]),
        widgets,
      })),
    },
  };
  return { status: 'screenshot-ready' as const, evidence, pixels: Buffer.concat(images) };
}

test.skipIf(!enabled)(
  'claims exclusively, recovers expired attempts, and rejects both late owners',
  async () => {
    const { id, chatId, signal } = await submit();
    const claims = (await Promise.all([queue.claimRender(), queue.claimRender()])).filter(Boolean);
    expect(claims).toHaveLength(1);
    const first = claims[0]!;
    expect(first.id).toBe(id);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'rendering' },
    ]);
    await expireAttempt(id);
    expect(await queue.finishRender(first, { status: 'failed' })).toBe(0);
    const recovered = await queue.claimRender();
    expect(recovered?.id).toBe(id);
    expect(await queue.finishRender(first, syntheticEvidence(first))).toBe(0);
    expect(await service.readScreenshotReady(userId, chatId, id, signal)).toBeNull();
    await expireAttempt(id);
    expect(await queue.claimRender()).toBeNull();
    expect(await queue.finishRender(recovered!, { status: 'stale' })).toBe(0);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'failed' },
    ]);
  },
);

test.skipIf(!enabled)(
  'the claimed render becomes stale before launch when source access is revoked',
  async () => {
    const { id, chatId, signal } = await submit();
    await prisma.client.website.update({ where: { id: site }, data: { userId: other } });
    try {
      const claimed = await queue.claimRender();
      expect(claimed?.id).toBe(id);
      const { runQueuedRender } = await import('./worker');
      // No Docker configuration: current authority must fail before bootstrap or query preparation.
      await runQueuedRender(claimed!, signal);
      expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
        { id, status: 'stale' },
      ]);
      expect(await service.readScreenshotReady(userId, chatId, id, signal)).toBeNull();
      expect(await service.chatVisualJobs(other, chatId, signal)).toBeNull();
    } finally {
      await prisma.client.website.update({ where: { id: site }, data: { userId } });
    }
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([{ id, status: 'stale' }]);
  },
);

test.skipIf(!enabled)(
  'hands screenshots only to the owner once, without dispatching background vision',
  async () => {
    const { id, chatId, signal } = await submit(userId, true);
    const job = await queue.claimRender();
    expect(job?.id).toBe(id);
    await queue.finishRender(job!, syntheticEvidence(job!));
    const { claimInspection } = await import('./inspection-store');
    expect(await claimInspection()).toBeNull();
    expect(await service.deliverAssistantRender(other, chatId, id, signal)).toBeNull();
    const delivery = await service.deliverAssistantRender(userId, chatId, id, signal);
    expect(delivery?.images).toHaveLength(2);
    expect(await service.deliverAssistantRender(userId, chatId, id, signal)).toBeNull();
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'inspecting' },
    ]);
    const next = await submit();
    expect(await queue.claimRender()).toBeNull();
    expect(await delivery?.renew()).toBe(1);
    await delivery?.release(true);
    expect(await delivery?.renew()).toBe(0);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'rendered' },
    ]);
    expect((await queue.claimRender())?.id).toBe(next.id);
  },
);

test.skipIf(!enabled)(
  'does not publish native evidence past the claim-relative cutoff',
  async () => {
    const { id, chatId, signal } = await submit();
    const claim = (await queue.claimRender({ platformManaged: true }))!;
    expect(claim.id).toBe(id);
    const { Prisma } = await import('@/generated/prisma/client');
    await prisma.client.$executeRaw(Prisma.sql`UPDATE analyst_render_job
    SET native_render_until = clock_timestamp() - interval '1 second' WHERE id = ${id}::uuid`);
    expect(await queue.remainingRenderLeaseMs(claim, { forRender: true })).toBe(0);
    await queue.finishRender(claim, syntheticEvidence(claim));
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'failed' },
    ]);
  },
);

test.skipIf(!enabled)('disconnect does not cancel an already enqueued task', async () => {
  const { id } = await submit();
  const claim = (await queue.claimRender())!;
  expect(claim.id).toBe(id);
  expect(await queue.cancelDisconnectedRenderTask(claim)).toBe(0);
  expect(await prisma.client.analystTask.findFirst({ where: { id: claim.taskId } })).toMatchObject({
    status: 'running',
  });
  await queue.finishRender(claim, { status: 'failed' });
  expect(await queue.cancelDisconnectedRenderTask(claim)).toBe(1);
  expect(await prisma.client.analystTask.findFirst({ where: { id: claim.taskId } })).toMatchObject({
    status: 'cancelled',
  });
});

test.skipIf(!enabled).each(['rendering', 'screenshot-ready', 'delivery-pending'] as const)(
  'disconnect cancels when the retained %s job expired without a sweep',
  async phase => {
    const { id, chatId, signal } = await submit(userId, true);
    const claim = (await queue.claimRender({ platformManaged: true }))!;
    expect(claim.id).toBe(id);
    if (phase !== 'rendering') await queue.finishRender(claim, syntheticEvidence(claim));
    if (phase === 'delivery-pending') {
      expect(await service.deliverAssistantRender(userId, chatId, id, signal)).not.toBeNull();
    }
    expect(await queue.cancelDisconnectedRenderTask(claim)).toBe(0);
    const { Prisma } = await import('@/generated/prisma/client');
    const past = Prisma.sql`clock_timestamp() - interval '1 second'`;
    const expire =
      phase === 'rendering'
        ? Prisma.sql`UPDATE analyst_render_job SET native_render_until = ${past} WHERE id = ${id}::uuid`
        : phase === 'screenshot-ready'
          ? Prisma.sql`UPDATE analyst_render_job SET artifact_until = ${past} WHERE id = ${id}::uuid`
          : Prisma.sql`UPDATE analyst_render_slot SET lease_until = ${past} WHERE job_id = ${id}::uuid`;
    expect(await prisma.client.$executeRaw(expire)).toBe(1);
    expect(await queue.cancelDisconnectedRenderTask(claim)).toBe(1);
    const [job] = await prisma.client.$queryRaw<{ status: string; cleanup_required: boolean }[]>(
      Prisma.sql`SELECT j.status, s.cleanup_required FROM analyst_render_job j
        JOIN analyst_render_slot s ON s.job_id = j.id WHERE j.id = ${id}::uuid`,
    );
    expect(job).toEqual({ status: phase, cleanup_required: phase === 'rendering' });
  },
);

test.skipIf(!enabled)(
  'expired final legacy inspection does not shield disconnect before sweep',
  async () => {
    const { id } = await submit();
    const render = (await queue.claimRender())!;
    expect(render.id).toBe(id);
    await queue.finishRender(render, syntheticEvidence(render));
    const { Prisma } = await import('@/generated/prisma/client');
    await prisma.client.$executeRaw(Prisma.sql`UPDATE analyst_render_job
    SET inspection_attempts = 2 WHERE id = ${id}::uuid`);
    const { claimInspection } = await import('./inspection-store');
    expect(await claimInspection()).toMatchObject({ id, settlementOnly: true });
    expect(await queue.cancelDisconnectedRenderTask(render)).toBe(0);
    await prisma.client.$executeRaw(Prisma.sql`UPDATE analyst_render_job
    SET inspection_until = clock_timestamp() - interval '1 second' WHERE id = ${id}::uuid`);
    expect(await queue.cancelDisconnectedRenderTask(render)).toBe(1);
    const [row] = await prisma.client.$queryRaw<
      { status: string; phase: string; fresh: boolean }[]
    >(
      Prisma.sql`SELECT j.status, s.phase, j.artifact_until > clock_timestamp() AS fresh
      FROM analyst_render_job j JOIN analyst_render_slot s ON s.job_id = j.id WHERE j.id = ${id}::uuid`,
    );
    expect(row).toEqual({ status: 'screenshot-ready', phase: 'inspect', fresh: true });
  },
);

test.skipIf(!enabled)(
  'an expired unacknowledged screenshot is never reported rendered',
  async () => {
    const { id, chatId, signal } = await submit(userId, true);
    const job = (await queue.claimRender())!;
    await queue.finishRender(job, syntheticEvidence(job));
    const delivery = await service.deliverAssistantRender(userId, chatId, id, signal);
    expect(delivery?.images).toHaveLength(2);
    const { Prisma } = await import('@/generated/prisma/client');
    await prisma.client.$executeRaw(Prisma.sql`UPDATE analyst_render_slot
    SET lease_until = clock_timestamp() - interval '1 second' WHERE job_id = ${id}::uuid`);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'failed' },
    ]);
    expect(await delivery?.renew()).toBe(0);
    await delivery?.release(true);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'failed' },
    ]);
  },
);

test.skipIf(!enabled)(
  'an abandoned native render becomes failed without freeing its user slot',
  async () => {
    const first = await submit();
    const waiting = await submit();
    const job = await queue.claimRender({ platformManaged: true });
    expect(job?.id).toBe(first.id);
    const { Prisma } = await import('@/generated/prisma/client');
    await prisma.client.$executeRaw(Prisma.sql`UPDATE analyst_render_job
      SET native_render_until = clock_timestamp() - interval '1 second' WHERE id = ${first.id}::uuid`);
    expect(await service.chatVisualJobs(userId, first.chatId, first.signal)).toEqual([
      { id: first.id, status: 'failed' },
    ]);
    expect(await queue.claimRender()).toBeNull();
    expect(await service.chatVisualJobs(userId, waiting.chatId, waiting.signal)).toEqual([
      { id: waiting.id, status: 'queued' },
    ]);
  },
);

test.skipIf(!enabled)('publishes failed without releasing an unconfirmed render slot', async () => {
  const first = await submit();
  const job = await queue.claimRender({ platformManaged: true });
  expect(job?.id).toBe(first.id);
  expect(await queue.failRenderWithUnconfirmedCleanup(job!)).toBe(1);
  expect(await service.chatVisualJobs(userId, first.chatId, first.signal)).toEqual([
    { id: first.id, status: 'failed' },
  ]);
  await submit();
  const next = await submit(other);
  expect((await queue.claimRender())?.id).toBe(next.id);
  expect(await queue.claimRender()).toBeNull();
});

test.skipIf(!enabled)(
  'only the owning chat can read validated PNGs, and a changed analysis cannot inherit readiness',
  async () => {
    const { id, chatId, signal } = await submit();
    const claimed = await queue.claimRender();
    expect(claimed?.id).toBe(id);
    const valid = syntheticEvidence(claimed!);
    await expect(
      queue.finishRender(claimed!, { ...valid, pixels: Buffer.alloc(valid.pixels.length) }),
    ).rejects.toThrow();
    expect(await queue.finishRender(claimed!, valid)).toBe(1);
    const ready = await service.readScreenshotReady(userId, chatId, id, signal);
    expect(ready?.receipt.status).toBe('rendered_not_inspected');
    expect(ready?.images.map(image => image.hash)).toEqual(
      valid.evidence.receipt.views.map(view => view.hash),
    );
    expect(await service.readScreenshotReady(other, chatId, id, signal)).toBeNull();
    expect(await service.readScreenshotReady(userId, randomUUID(), id, signal)).toBeNull();
    await prisma.client.savedAnalysis.update({
      where: { id: analysisId },
      data: { revision: { increment: 1 } },
    });
    expect(await service.readScreenshotReady(userId, chatId, id, signal)).toBeNull();
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([{ id, status: 'stale' }]);
  },
);

async function screenshotReady(principal = userId) {
  const submitted = await submit(principal);
  const render = await queue.claimRender();
  expect(render?.id).toBe(submitted.id);
  expect(await queue.finishRender(render!, syntheticEvidence(render!))).toBe(1);
  // Observe the intermediate state before giving the independently scheduled inspector a claim.
  expect(await service.chatVisualJobs(principal, submitted.chatId, submitted.signal)).toEqual([
    { id: submitted.id, status: 'screenshot-ready' },
  ]);
  expect(await messages(submitted.chatId, submitted.id, principal)).toHaveLength(0);
  return submitted;
}

const syntheticReply: VisionProvider['inspect'] = async panels => ({
  observations: panels.flatMap(({ view }) =>
    view.widgets.map(widget => ({
      widgetId: widget.id,
      hash: view.hash,
      issue: 'none',
      note: 'synthetic output',
    })),
  ),
});

async function messages(chatId: string, jobId: string, principal = userId) {
  const { store } = await import('../../store');
  const chat = await store.get(principal, chatId);
  return chat?.messages.filter(message => message.id === jobId);
}

test.skipIf(!enabled)(
  'inspection permits independent users, and expiry after dispatch cannot resend or duplicate the originating chat result',
  async () => {
    const { id, chatId, signal } = await screenshotReady();
    const inspection = await import('./inspection-store');
    const { runQueuedInspection } = await import('./inspection-worker');
    const claims = (
      await Promise.all([inspection.claimInspection(), inspection.claimInspection()])
    ).filter(Boolean);
    expect(claims).toHaveLength(1);
    const first = claims[0]!;
    expect(first.id).toBe(id);
    const same = await submit();
    expect(await queue.claimRender()).toBeNull();
    const another = await screenshotReady(other);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'inspecting' },
    ]);
    const independent = await inspection.claimInspection();
    expect(independent?.id).toBe(another.id);
    await runQueuedInspection(independent!, signal, async () => ({
      allowed: async () => true,
      inspect: syntheticReply,
    }));
    expect(await inspection.claimInspection()).toBeNull();
    let disclosures = 0;
    const provider = async (): Promise<VisionProvider> => ({
      allowed: async () => true,
      async inspect(panels, abort) {
        disclosures++;
        const { Prisma } = await import('@/generated/prisma/client');
        // Simulate losing the lease after the provider has received input, then returning late.
        await prisma.client.$transaction([
          prisma.client.$executeRaw(
            Prisma.sql`UPDATE analyst_render_job SET inspection_until = clock_timestamp() - interval '1 second' WHERE id = ${id}::uuid`,
          ),
          prisma.client.$executeRaw(
            Prisma.sql`UPDATE analyst_render_slot SET lease_until = clock_timestamp() - interval '1 second' WHERE job_id = ${id}::uuid`,
          ),
        ]);
        return syntheticReply(panels, abort);
      },
    });
    await runQueuedInspection(first, signal, provider);
    expect(await messages(chatId, id)).toHaveLength(0);
    const recovered = await inspection.claimInspection();
    expect(recovered?.id).toBe(id);
    await runQueuedInspection(recovered!, signal, provider);
    await runQueuedInspection(first, signal, provider);
    expect(disclosures).toBe(1);
    expect(await messages(chatId, id)).toHaveLength(1);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'inspection-failed' },
    ]);
    expect(await messages(another.chatId, id, other)).toHaveLength(0);
    expect((await queue.claimRender())?.id).toBe(same.id);
    expect(await messages(another.chatId, another.id, other)).toHaveLength(1);
    expect(await service.chatVisualJobs(other, another.chatId, signal)).toEqual([
      { id: another.id, status: 'inspected' },
    ]);
  },
  20_000,
);

test.skipIf(!enabled)(
  'deleting a chat during dispatch holds that user until the call returns without publishing',
  async () => {
    const first = await screenshotReady();
    const same = await submit();
    const otherJob = await screenshotReady(other);
    const inspection = await import('./inspection-store');
    const { runQueuedInspection } = await import('./inspection-worker');
    const firstLease = await inspection.claimInspection();
    expect(firstLease?.id).toBe(first.id);
    const replica = worker();
    let disclosures = 0;
    let reachedProviderReturn = false;
    try {
      await runQueuedInspection(firstLease!, first.signal, async () => ({
        allowed: async () => true,
        async inspect(panels, abort) {
          disclosures++;
          await prisma.client.aiChat.delete({ where: { id: first.chatId } });
          expect(await replica.claim()).toBeNull();
          const parallel = await inspection.claimInspection();
          expect(parallel?.id).toBe(otherJob.id);
          await runQueuedInspection(parallel!, abort, async () => ({
            allowed: async () => true,
            inspect: syntheticReply,
          }));
          expect(await replica.claim()).toBeNull();
          reachedProviderReturn = true;
          return syntheticReply(panels, abort);
        },
      }));
      expect(disclosures).toBe(1);
      // The transport wraps failures, including assertion exceptions inside the fake provider.
      expect(reachedProviderReturn).toBe(true);
      expect(await messages(first.chatId, first.id)).toBeUndefined();
      expect(await messages(otherJob.chatId, first.id, other)).toHaveLength(0);
      expect(await messages(otherJob.chatId, otherJob.id, other)).toHaveLength(1);
      expect((await replica.claim())?.id).toBe(same.id);
    } finally {
      await replica.stop();
    }
  },
  20_000,
);

test
  .skipIf(!enabled)
  .each(['before disclosure', 'while provider is running', 'analysis revision changes'])(
  'a stale target (%s) cannot yield an inspection result',
  async when => {
    const { id, chatId, signal } = await screenshotReady();
    const { claimInspection } = await import('./inspection-store');
    const { runQueuedInspection } = await import('./inspection-worker');
    const job = await claimInspection();
    expect(job?.id).toBe(id);
    const revoke = () =>
      prisma.client.website.update({ where: { id: site }, data: { userId: other } });
    let disclosures = 0;
    try {
      await runQueuedInspection(job!, signal, async () => ({
        async allowed() {
          if (when === 'before disclosure') await revoke();
          return true;
        },
        async inspect(panels, abort) {
          disclosures++;
          if (when === 'analysis revision changes') {
            await prisma.client.savedAnalysis.update({
              where: { id: analysisId },
              data: { revision: { increment: 1 } },
            });
          } else await revoke();
          return syntheticReply(panels, abort);
        },
      }));
      expect(await messages(chatId, id)).toHaveLength(0);
      expect(disclosures).toBe(when === 'before disclosure' ? 0 : 1);
      expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
        { id, status: 'stale' },
      ]);
    } finally {
      await prisma.client.website.update({ where: { id: site }, data: { userId } });
    }
  },
  20_000,
);
