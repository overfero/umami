// @vitest-environment node
import { fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { fixtureSchema } from '@/lib/ai/fixture-database.mjs';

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
    const first = await submit(userId, true);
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
      const delivery = await service.deliverAssistantRender(
        userId,
        first.chatId,
        first.id,
        first.signal,
      );
      expect(delivery?.images).toHaveLength(2);
      expect(await blocked.claim()).toBeNull();
      await delivery?.release(true);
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
      expect(await authority.currentRenderTarget(claimed!, signal)).toBe(false);
      await queue.finishRender(claimed!, { status: 'stale' });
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
