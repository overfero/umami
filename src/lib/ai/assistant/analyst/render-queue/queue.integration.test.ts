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
  await prisma.client.$transaction([
    prisma.client.aiChat.deleteMany({ where: { id: { in: [...testChats.keys()] } } }),
    prisma.client.analystRenderSlot.deleteMany({ where: { jobId: { in: jobIds } } }),
  ]);
  testChats.clear();
});

afterAll(async () => {
  if (prisma) await prisma.client.$disconnect();
  // Namespace is exclusively owned and dropped by the fixture launcher, not this test.
});

async function submit(principal = userId) {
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
  );
  testChats.set(chat.id, id);
  expect(id).not.toBeNull();
  return { id: id!, chatId: chat.id, signal };
}

type Lease = import('./store').RenderLease;

function worker() {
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
      return (await send('claim')).job;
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
  'admits two replicas by default, skipping a queued job for a busy user',
  async () => {
    const first = await submit();
    const same = await submit();
    const second = await submit(other);
    const waiting = await submit(third);
    const workers = [worker(), worker(), worker()];
    try {
      const claims = await Promise.all(workers.map(w => w.claim()));
      expect(claims.filter(Boolean)).toHaveLength(2);
      expect(claims.map(job => job?.id)).toEqual(expect.arrayContaining([first.id, second.id]));
      const blocked = workers[claims.indexOf(null)];
      const otherLease = claims.find(job => job?.id === second.id)!;

      // Publishing the screenshot frees the render slot without waiting for an inspector.
      const rendered = claims.find(job => job?.id === first.id)!;
      expect(await queue.finishRender(rendered, syntheticEvidence(rendered))).toBe(1);
      const next = await blocked.claim();
      expect(next?.id).toBe(same.id);
      expect(await workers[claims.indexOf(rendered)].claim()).toBeNull();
      expect(await queue.finishRender(next!, { status: 'failed' })).toBe(1);
      const last = await blocked.claim();
      expect(last?.id).toBe(waiting.id);
      expect(await queue.finishRender(last!, { status: 'failed' })).toBe(1);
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

async function setLimit(limit: string) {
  const { Prisma } = await import('@/generated/prisma/client');
  return prisma.client.$executeRaw(Prisma.sql`
    UPDATE analyst_render_config SET max_active = ${limit}::text::integer WHERE id = 1`);
}

test.skipIf(!enabled)(
  'applies one shared override and rejects invalid values without changing it',
  async () => {
    const first = await submit();
    const waiting = await submit(other);
    const workers = [worker(), worker()];
    try {
      expect(await setLimit('1')).toBe(1);
      for (const value of ['0', '-1', '9', '1.5', 'not-a-number', '']) {
        await expect(setLimit(value)).rejects.toThrow();
      }
      const claims = await Promise.all(workers.map(w => w.claim()));
      const active = claims.find(Boolean)!;
      expect(claims.filter(Boolean).map(job => job!.id)).toEqual([first.id]);
      const idle = workers[claims.indexOf(null)];
      expect(await idle.claim()).toBeNull();
      expect(await setLimit('2')).toBe(1);
      const next = await idle.claim();
      expect(next?.id).toBe(waiting.id);
      // Lowering the limit does not evict an active worker or open a new slot prematurely.
      expect(await setLimit('1')).toBe(1);
      const queued = await submit(third);
      expect(await queue.ownsLease(next!)).toBe(true);
      expect(await queue.ownsLease(active)).toBe(true);
      expect(await queue.finishRender(active, { status: 'failed' })).toBe(1);
      const freed = workers[claims.indexOf(active)];
      expect(await freed.claim()).toBeNull();
      expect(await queue.finishRender(next!, { status: 'failed' })).toBe(1);
      const last = await freed.claim();
      expect(last?.id).toBe(queued.id);
      expect(await queue.finishRender(last!, { status: 'failed' })).toBe(1);
    } finally {
      await Promise.all(workers.map(w => w.stop()));
      await setLimit('2');
    }
  },
  30_000,
);

test.skipIf(!enabled)(
  'retains capacity after process death, then fences the old owner on recovery',
  async () => {
    const first = await submit();
    const waiting = await submit(other);
    const dead = worker();
    const survivor = worker();
    try {
      await setLimit('1');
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
      await setLimit('2');
    }
  },
  30_000,
);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

test.skipIf(!enabled)(
  'holds capacity through restricted cleanup and retains an unconfirmed slot until expiry',
  async () => {
    const first = await submit();
    const cleaning = deferred();
    const releaseCleanup = deferred();
    const shutdown = new AbortController();
    const { createDockerLauncher } = await import('@/lib/analyst-verifier/launcher.mjs');
    const { registerIsolatedLauncher } = await import('@/lib/analyst-verifier/port.mjs');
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
    registerIsolatedLauncher(createDockerLauncher({ spawn: fakeDocker as any }));
    const replica = worker();
    let run: ReturnType<typeof import('./worker').runQueuedRender> | undefined;
    try {
      const job = await queue.claimRender();
      expect(job?.id).toBe(first.id);
      const waiting = await submit();
      // There is spare global capacity, but the active principal cannot use a second slot.
      // Warm the competing worker's connection before the launcher's cleanup deadline starts.
      expect(await replica.claim()).toBeNull();
      const { runQueuedRender } = await import('./worker');
      run = runQueuedRender(job!, shutdown.signal);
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

      // On the next attempt the daemon cannot prove absence. Ending the worker iteration is not
      // permission to free either the global slot or the per-user slot before lease recovery.
      confirmCleanup = false;
      run = runQueuedRender(next!, shutdown.signal);
      await expect(run).rejects.toThrow('worker_cleanup_failed');
      const sameUser = await submit();
      const secondUser = await submit(other);
      const thirdUser = await submit(third);
      const active = await replica.claim();
      expect(active?.id).toBe(secondUser.id);
      expect(await queue.claimRender()).toBeNull();
      await expireAttempt(next!.id);
      for (const expected of [waiting, sameUser, thirdUser]) {
        const claimed = await queue.claimRender();
        expect(claimed?.id).toBe(expected.id);
        expect(await queue.finishRender(claimed!, { status: 'failed' })).toBe(1);
      }
      expect(await queue.finishRender(active!, { status: 'failed' })).toBe(1);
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

async function screenshotReady() {
  const submitted = await submit();
  const render = await queue.claimRender();
  expect(render?.id).toBe(submitted.id);
  expect(await queue.finishRender(render!, syntheticEvidence(render!))).toBe(1);
  // Observe the intermediate state before giving the independently scheduled inspector a claim.
  expect(await service.chatVisualJobs(userId, submitted.chatId, submitted.signal)).toEqual([
    { id: submitted.id, status: 'screenshot-ready' },
  ]);
  expect(await messages(submitted.chatId, submitted.id)).toHaveLength(0);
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

async function messages(chatId: string, jobId: string) {
  const { store } = await import('../../store');
  const chat = await store.get(userId, chatId);
  return chat?.messages.filter(message => message.id === jobId);
}

test.skipIf(!enabled)(
  'inspection is independently serialized, and expiry after dispatch cannot resend or duplicate the originating chat result',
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
    const another = await submit();
    const render = await queue.claimRender();
    expect(render?.id).toBe(another.id);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'inspecting' },
    ]);
    expect(await queue.finishRender(render!, syntheticEvidence(render!))).toBe(1);
    expect(await inspection.claimInspection()).toBeNull();
    let disclosures = 0;
    const provider = async (): Promise<VisionProvider> => ({
      allowed: async () => true,
      async inspect(panels, abort) {
        disclosures++;
        const { Prisma } = await import('@/generated/prisma/client');
        // Simulate losing the lease after the provider has received input, then returning late.
        await prisma.client.$executeRaw(Prisma.sql`UPDATE analyst_render_job
        SET inspection_until = clock_timestamp() - interval '1 second' WHERE id = ${id}::uuid`);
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
    expect(await messages(another.chatId, id)).toHaveLength(0);
    const next = await inspection.claimInspection();
    expect(next?.id).toBe(another.id);
    await runQueuedInspection(next!, signal, async () => ({
      allowed: async () => true,
      inspect: syntheticReply,
    }));
    expect(await messages(another.chatId, another.id)).toHaveLength(1);
    expect(await service.chatVisualJobs(userId, another.chatId, signal)).toEqual([
      { id: another.id, status: 'inspected' },
    ]);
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
