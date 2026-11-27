// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { afterAll, beforeAll, expect, it } from 'vitest';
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
const boardId = randomUUID();
const analysisId = randomUUID();
const site = randomUUID();
const definitionHash = 'a'.repeat(64);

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
    data: [userId, other].map(id => ({
      id,
      username: `queue-${id}`,
      role: 'user',
      password: 'not-a-login',
    })),
  });
  await prisma.client.website.create({
    data: { id: site, name: 'Offline', userId, domain: 'synthetic.invalid' },
  });
  const { normalizeDefinition } = await import('@/lib/analyst/definition');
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
}, 20_000);

afterAll(async () => {
  if (prisma) await prisma.client.$disconnect();
  // Namespace is exclusively owned and dropped by the fixture launcher, not this test.
});

async function submit() {
  const chat = await createChat(userId, 'Queue integration');
  const task = await ensureTask(userId, chat.id, 'Render');
  const signal = new AbortController().signal;
  const target = await authority.captureRenderTarget(userId, boardId, signal);
  expect(target).not.toBeNull();
  const id = await queue.enqueueRender(
    { chatId: chat.id, userId, taskId: task.id },
    target!,
    signal,
  );
  expect(id).not.toBeNull();
  return { id: id!, chatId: chat.id, signal };
}

function syntheticEvidence(job: NonNullable<Awaited<ReturnType<typeof queue.claimRender>>>) {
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
        widgets: [{ id: 'w1', state: 'rendered', definitionHash, executionId: randomUUID() }],
      })),
    },
  };
  return { status: 'screenshot-ready' as const, evidence, pixels: Buffer.concat(images) };
}

it.skipIf(!enabled)(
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
    // Fault injection only: expire the lease in PostgreSQL rather than waiting real minutes.
    const { Prisma } = await import('@/generated/prisma/client');
    const expire = () =>
      prisma.client.$executeRaw(Prisma.sql`
    UPDATE analyst_render_job SET lease_until = clock_timestamp() - interval '1 second' WHERE id = ${id}::uuid`);
    await expire();
    expect(await queue.finishRender(first, { status: 'failed' })).toBe(0);
    const recovered = await queue.claimRender();
    expect(recovered?.id).toBe(id);
    expect(await queue.finishRender(first, syntheticEvidence(first))).toBe(0);
    expect(await service.readScreenshotReady(userId, chatId, id, signal)).toBeNull();
    await expire();
    expect(await queue.claimRender()).toBeNull();
    expect(await queue.finishRender(recovered!, { status: 'stale' })).toBe(0);
    expect(await service.chatVisualJobs(userId, chatId, signal)).toEqual([
      { id, status: 'failed' },
    ]);
  },
);

it.skipIf(!enabled)(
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

it.skipIf(!enabled)(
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
