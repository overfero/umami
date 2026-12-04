import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { validateImage, IMAGE_LIMIT, JOB_IMAGE_LIMIT } from '@/lib/analyst-verifier/images.mjs';
import { Prisma, PrismaClient } from '@/generated/prisma/client';
import { prismaSessionConfig } from '@/lib/prisma-session';
import type { TaskScope } from '../task';
import type { RestrictedReceipt } from '../deps';
import { analysisRevisionsSchema, expectedWidgetsSchema, type RenderTarget } from './target';
import type { VisualJobStatus } from '../../protocol';

const MAX_JOBS = 64;
const MAX_USER_JOBS = 8;
const RENDER_LEASE_SECONDS = 150;
const NATIVE_RENDER_SECONDS = 60;
const expiredNativeRender = Prisma.sql`status = 'rendering' AND native_render_until <= clock_timestamp()`;
const LOCK = 1201484133;
const dbKey = Symbol.for('umami.analystRenderQueue.db');
const shared = globalThis as typeof globalThis & { [dbKey]?: PrismaClient };

function db() {
  // Primary only, separate bounded pool. Do not attach general query logging (pixel binds).
  if (!shared[dbKey]) {
    const { config, schema } = databaseConfig();
    shared[dbKey] = new PrismaClient({
      adapter: new PrismaPg(
        {
          ...config,
          max: 4,
          connectionTimeoutMillis: 2000,
          statement_timeout: 3000,
        },
        { schema },
      ),
    });
  }
  return shared[dbKey];
}

function databaseConfig() {
  const config = prismaSessionConfig(process.env.DATABASE_URL!);
  try {
    return {
      config,
      schema: new URL(config.connectionString).searchParams.get('schema') ?? 'public',
    };
  } catch {
    throw new Error('Invalid queue database configuration');
  }
}

export function queueTransaction<T>(
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  isolationLevel: Prisma.TransactionIsolationLevel = Prisma.TransactionIsolationLevel.ReadCommitted,
) {
  return db().$transaction(
    async tx => {
      // Bind the schema as data, quote it in PostgreSQL, and scope it to this transaction.
      const { schema } = databaseConfig();
      await tx.$queryRaw(
        Prisma.sql`SELECT pg_catalog.set_config('search_path', pg_catalog.quote_ident(${schema}), true)`,
      );
      return work(tx);
    },
    { maxWait: 2000, timeout: 6500, isolationLevel },
  );
}

const transaction = queueTransaction;

export type RenderTargetRow = {
  user_id: string;
  chat_id: string;
  task_id: string;
  board_id: string;
  board_revision: number;
  analysis_revisions: unknown;
  expected_widgets: unknown;
};

type Row = RenderTargetRow & {
  id: string;
  status: VisualJobStatus;
  expired: boolean;
};

export function readRenderTarget(row: RenderTargetRow): TaskScope & RenderTarget {
  return {
    userId: row.user_id,
    chatId: row.chat_id,
    taskId: row.task_id,
    boardId: row.board_id,
    boardRevision: row.board_revision,
    analysisRevisions: analysisRevisionsSchema.parse(row.analysis_revisions),
    expectedWidgets: expectedWidgetsSchema.parse(row.expected_widgets),
  };
}

async function sweep(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`DELETE FROM analyst_render_job WHERE retain_until <= clock_timestamp()`;
  await tx.$executeRaw`
    UPDATE analyst_render_job
       SET status = 'stale', receipt = NULL, pixels = NULL, artifact_until = NULL,
           lease_token = NULL, lease_until = NULL
     WHERE (status = 'screenshot-ready' AND (
              artifact_until <= clock_timestamp() OR deadline_at <= clock_timestamp()))
        OR (status = 'queued' AND deadline_at <= clock_timestamp())`;
  await tx.$executeRaw`
    UPDATE analyst_render_job
       SET status = CASE
           WHEN browser_capture THEN 'failed'
           WHEN deadline_at <= clock_timestamp() THEN 'stale'
           WHEN attempts >= 2 THEN 'failed'
           ELSE 'queued' END,
           lease_token = NULL, lease_until = NULL
     WHERE status = 'rendering' AND lease_until <= transaction_timestamp()
       AND NOT EXISTS (SELECT 1 FROM analyst_render_slot slot WHERE slot.job_id = analyst_render_job.id
         AND slot.lease_token = analyst_render_job.lease_token
         AND (slot.cleanup_required OR slot.lease_until > transaction_timestamp()))`;
  // Status can expire independently of the cleanup fence. A crashed host does not
  // prove teardown; only the original attempt or platform recovery may clear its slot.
  await tx.$executeRaw`UPDATE analyst_render_job j SET status = 'failed',
    lease_token = NULL, lease_until = NULL
    WHERE j.status = 'rendering' AND (j.native_render_until <= clock_timestamp()
      OR j.lease_until <= transaction_timestamp())
      AND EXISTS (SELECT 1 FROM analyst_render_slot s WHERE s.job_id = j.id
        AND s.lease_token = j.lease_token AND s.phase = 'render' AND s.cleanup_required)`;
  await sweepInspection(tx);
  await tx.$executeRaw`UPDATE analyst_render_job j SET status = 'failed'
    WHERE j.status = 'delivery-pending' AND NOT EXISTS (SELECT 1 FROM analyst_render_slot s
      WHERE s.job_id = j.id AND s.phase = 'inspect' AND s.lease_until > transaction_timestamp())`;
  // An expired inspection can be recovered without permitting a competing render in the gap.
  await tx.$executeRaw`UPDATE analyst_render_slot s SET phase = 'handoff',
    lease_until = LEAST(j.artifact_until, j.deadline_at, j.retain_until)
    FROM analyst_render_job j WHERE s.job_id = j.id AND s.phase = 'inspect'
      AND s.lease_until <= transaction_timestamp() AND j.status = 'screenshot-ready'
      AND j.inspection_attempts < 3
      AND LEAST(j.artifact_until, j.deadline_at, j.retain_until) > clock_timestamp()`;
  // Use the same cutoff for recovery and slot expiry, even if a lease expires mid-sweep.
  await tx.$executeRaw`DELETE FROM analyst_render_slot slot WHERE NOT slot.cleanup_required
    AND (slot.lease_until <= transaction_timestamp() OR (slot.phase = 'handoff' AND NOT EXISTS (
      SELECT 1 FROM analyst_render_job job WHERE job.id = slot.job_id AND job.status = 'screenshot-ready')))`;
}

async function sweepInspection(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`
    UPDATE analyst_render_job SET inspection_token = NULL, inspection_until = NULL
    WHERE status = 'stale' AND inspection_until <= clock_timestamp()`;
  await tx.$executeRaw`
    UPDATE analyst_render_job SET status = 'inspection-failed', receipt = NULL, pixels = NULL,
      artifact_until = NULL, inspection_token = NULL, inspection_until = NULL
    WHERE status = 'screenshot-ready' AND inspection_attempts >= 3
      AND inspection_until <= clock_timestamp()`;
}

export async function lockVisualAdmission(tx: Prisma.TransactionClient) {
  // Serialize short admission/maintenance transactions; never hold this lock during rendering.
  await tx.$queryRaw(Prisma.sql`SELECT 1 AS locked FROM pg_advisory_xact_lock(${LOCK}::bigint)`);
  await sweep(tx);
}

export function maintainInspectionQueue() {
  // Purge expired evidence even when no inspector claim is eligible. This path does not
  // touch detached slots; claim-time maintenance applies their separate phase rules.
  return transaction(async tx => {
    await tx.$executeRaw`
      DELETE FROM analyst_render_job WHERE retain_until <= clock_timestamp()
        AND status IN ('screenshot-ready', 'rendered', 'inspected', 'inspection-failed', 'stale', 'failed')`;
    await tx.$executeRaw`
      UPDATE analyst_render_job SET status = 'stale', receipt = NULL, pixels = NULL, artifact_until = NULL
      WHERE status = 'screenshot-ready'
        AND (artifact_until <= clock_timestamp() OR deadline_at <= clock_timestamp())`;
    await sweepInspection(tx);
  });
}

export function cancelDisconnectedRenderTask(scope: TaskScope) {
  return transaction(async tx => {
    // Same lock as enqueue: whichever transaction commits first determines whether work survives.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM analyst_task WHERE id = ${scope.taskId}::uuid
      AND chat_id = ${scope.chatId}::uuid AND user_id = ${scope.userId}::uuid FOR UPDATE`);
    return tx.$executeRaw(Prisma.sql`UPDATE analyst_task task SET status = 'cancelled', paused_at = NULL,
      updated_at = clock_timestamp()
      WHERE task.id = ${scope.taskId}::uuid AND task.chat_id = ${scope.chatId}::uuid
        AND task.user_id = ${scope.userId}::uuid AND task.status IN ('running', 'awaiting_user', 'blocked')
        AND NOT EXISTS (SELECT 1 FROM analyst_render_job j WHERE j.task_id = task.id
          AND j.chat_id = task.chat_id AND j.user_id = task.user_id
          AND j.retain_until > statement_timestamp()
          AND (
            (j.status = 'delivery-pending' AND EXISTS (
              SELECT 1 FROM analyst_render_slot s WHERE s.job_id = j.id AND s.user_id = j.user_id
                AND s.phase = 'inspect' AND s.lease_until > statement_timestamp()))
            OR (j.deadline_at > statement_timestamp() AND (
              j.status = 'queued'
              OR (j.status = 'rendering' AND j.lease_until > statement_timestamp()
                AND (j.native_render_until IS NULL OR j.native_render_until > statement_timestamp()))
              OR (j.status = 'screenshot-ready' AND j.artifact_until > statement_timestamp()
                AND (j.assistant_delivery OR j.inspection_attempts < 3 OR (
                  j.inspection_until > statement_timestamp() AND EXISTS (
                    SELECT 1 FROM analyst_render_slot s WHERE s.job_id = j.id AND s.user_id = j.user_id
                      AND s.phase = 'inspect' AND s.lease_token = j.inspection_token
                      AND s.lease_until > statement_timestamp()))))
            ))
          ))`);
  });
}

export function enqueueRender(
  scope: TaskScope,
  render: RenderTarget,
  signal: AbortSignal,
  { assistantDelivery = false, browserCapture = false } = {},
) {
  return transaction(async tx => {
    await lockVisualAdmission(tx);
    const [capacity] = await tx.$queryRaw<{ total: number; own: number }[]>`
      SELECT count(*)::int AS total, (count(*) FILTER (WHERE user_id = ${scope.userId}::uuid))::int AS own
      FROM analyst_render_job`;
    if (capacity.total >= MAX_JOBS || capacity.own >= MAX_USER_JOBS) return null;
    // Durable admission is the commit boundary. Enqueue and task cancellation serialize on the
    // task row; a cancellation that wins first cannot authorize a new job.
    const active = await tx.$queryRaw<{ id: string }[]>`
      SELECT task.id FROM analyst_task task JOIN ai_chat chat ON chat.chat_id = task.chat_id
      WHERE task.id = ${scope.taskId}::uuid AND chat.chat_id = ${scope.chatId}::uuid
        AND task.user_id = ${scope.userId}::uuid AND chat.user_id = task.user_id
        AND task.status IN ('running', 'awaiting_user') AND task.expires_at > clock_timestamp()
      FOR UPDATE OF task`;
    signal.throwIfAborted();
    if (!active.length) return null;
    const id = randomUUID();
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO analyst_render_job (id, user_id, chat_id, task_id, board_id, board_revision,
        analysis_revisions, expected_widgets, status, deadline_at, retain_until, assistant_delivery, browser_capture)
      VALUES (${id}::uuid, ${scope.userId}::uuid, ${scope.chatId}::uuid, ${scope.taskId}::uuid,
        ${render.boardId}::uuid, ${render.boardRevision}, ${JSON.stringify(render.analysisRevisions)}::jsonb,
        ${JSON.stringify(render.expectedWidgets)}::jsonb, 'queued',
        clock_timestamp() + CASE WHEN ${browserCapture} THEN interval '60 seconds' ELSE interval '15 minutes' END,
        clock_timestamp() + interval '1 hour', ${assistantDelivery}, ${browserCapture})`);
    signal.throwIfAborted();
    return id;
  });
}

export type RenderLease = NonNullable<Awaited<ReturnType<typeof claimRender>>>;

export function claimRender({
  platformManaged = false,
  browserJob,
}: {
  platformManaged?: boolean;
  browserJob?: { id: string; chatId: string; userId: string };
} = {}) {
  return transaction(async tx => {
    await lockVisualAdmission(tx);
    const token = randomUUID();
    const [row] = await tx.$queryRaw<Row[]>`
      UPDATE analyst_render_job job
      SET status = 'rendering', attempts = attempts + 1, lease_token = ${token}::uuid,
          lease_until = clock_timestamp() + ${browserJob ? 60 : RENDER_LEASE_SECONDS}::int * interval '1 second',
          native_render_until = CASE WHEN ${platformManaged}
            THEN clock_timestamp() + ${NATIVE_RENDER_SECONDS}::int * interval '1 second' ELSE NULL END
      WHERE job.id = (
        SELECT candidate.id FROM analyst_render_job candidate
        WHERE candidate.status = 'queued' AND candidate.deadline_at > clock_timestamp()
          AND ${
            browserJob
              ? Prisma.sql`candidate.browser_capture AND candidate.id = ${browserJob.id}::uuid
            AND candidate.chat_id = ${browserJob.chatId}::uuid AND candidate.user_id = ${browserJob.userId}::uuid`
              : Prisma.sql`NOT candidate.browser_capture`
          }
          AND candidate.attempts < ${browserJob ? 1 : 2}
          AND NOT EXISTS (SELECT 1 FROM analyst_render_slot active WHERE active.user_id = candidate.user_id)
          AND NOT EXISTS (SELECT 1 FROM analyst_render_job pending WHERE pending.user_id = candidate.user_id
            AND pending.status = 'screenshot-ready' AND pending.artifact_until > clock_timestamp()
            AND pending.deadline_at > clock_timestamp() AND pending.retain_until > clock_timestamp())
        ORDER BY candidate.created_at, candidate.id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, user_id, chat_id, task_id, board_id, board_revision, analysis_revisions, expected_widgets`;
    if (!row) return null;
    // Copy the exact DB expiry inside this same transaction. No FK: losing chat/job authority
    // cannot release a live slot. Platform attempts require positive cleanup even on crash.
    await tx.$executeRaw(Prisma.sql`
      INSERT INTO analyst_render_slot (job_id, user_id, lease_token, lease_until, cleanup_required)
      SELECT id, user_id, lease_token, lease_until, ${platformManaged}
      FROM analyst_render_job WHERE id = ${row.id}::uuid`);
    return { id: row.id, token, platformManaged, ...readRenderTarget(row) };
  });
}

export function currentBrowserClaim(userId: string, chatId: string, id: string) {
  return transaction(async tx => {
    const [row] = await tx.$queryRaw<
      (RenderTargetRow & { lease_token: ReturnType<typeof randomUUID> })[]
    >(Prisma.sql`
      SELECT user_id, chat_id, task_id, board_id, board_revision, analysis_revisions,
        expected_widgets, lease_token FROM analyst_render_job j
      WHERE j.id = ${id}::uuid AND j.user_id = ${userId}::uuid AND j.chat_id = ${chatId}::uuid
        AND j.browser_capture AND j.assistant_delivery AND j.status = 'rendering'
        AND j.lease_until > clock_timestamp() AND j.deadline_at > clock_timestamp()
        AND j.retain_until > clock_timestamp()
        AND EXISTS (SELECT 1 FROM analyst_render_slot s WHERE s.job_id = j.id AND s.phase = 'render'
          AND s.lease_token = j.lease_token AND s.lease_until > clock_timestamp())`);
    return row
      ? { id, token: row.lease_token, platformManaged: false, ...readRenderTarget(row) }
      : null;
  });
}

const fenced = (job: RenderLease) => Prisma.sql`
  id = ${job.id}::uuid AND status = 'rendering' AND lease_token = ${job.token}::uuid
  AND lease_until > clock_timestamp()
  AND EXISTS (SELECT 1 FROM analyst_render_slot slot WHERE slot.job_id = analyst_render_job.id
    AND slot.phase = 'render' AND slot.lease_token = ${job.token}::uuid
    AND slot.lease_until > clock_timestamp())`;

// Use the database clock for the worker's remaining lease budget, not a replica's wall clock.
export function remainingRenderLeaseMs(job: RenderLease, { forRender = false } = {}) {
  return transaction(async tx => {
    const [row] = await tx.$queryRaw<{ remaining: number }[]>`
      SELECT floor(extract(epoch FROM (${forRender && job.platformManaged ? Prisma.sql`native_render_until` : Prisma.sql`lease_until`} - clock_timestamp())) * 1000)::int AS remaining
      FROM analyst_render_job WHERE ${fenced(job)} AND deadline_at > clock_timestamp()
        AND user_id = ${job.userId}::uuid AND chat_id = ${job.chatId}::uuid AND task_id = ${job.taskId}::uuid`;
    return Math.max(0, row?.remaining ?? 0);
  });
}

export async function ownsLease(job: RenderLease) {
  return (await remainingRenderLeaseMs(job)) > 0;
}

export interface RenderEvidence {
  source?: 'user_browser';
  receipt: RestrictedReceipt;
  lengths: number[];
}

export function unpackEvidence(evidence: RenderEvidence, pixels: Uint8Array) {
  const { receipt, lengths } = evidence;
  if (
    receipt.status !== 'rendered_not_inspected' ||
    lengths.length < 1 ||
    lengths.length > 6 ||
    lengths.length !== receipt.views.length ||
    lengths.some(n => !Number.isInteger(n) || n < 1 || n > IMAGE_LIMIT) ||
    pixels.length > JOB_IMAGE_LIMIT ||
    lengths.reduce((sum, n) => sum + n, 0) !== pixels.length
  )
    throw new Error('invalid_render_evidence');
  let offset = 0;
  return lengths.map((length, index) => {
    const bytes = Buffer.from(pixels.subarray(offset, offset + length));
    offset += length;
    const mime = 'image/png';
    const hash = validateImage(bytes, mime);
    if (hash !== receipt.views[index].hash) throw new Error('invalid_render_evidence');
    return { bytes, mime, hash };
  });
}

/** Persist cleanup ownership before a launcher can run, not after an error or lost heartbeat. */
export function reserveRenderCleanup(job: RenderLease) {
  return transaction(tx =>
    tx.$executeRaw(Prisma.sql`
    UPDATE analyst_render_slot s SET cleanup_required = true
    WHERE s.job_id = ${job.id}::uuid AND s.user_id = ${job.userId}::uuid
      AND s.lease_token = ${job.token}::uuid AND s.phase = 'render'
      AND s.lease_until > clock_timestamp()
      AND EXISTS (SELECT 1 FROM analyst_render_job j WHERE j.id = s.job_id AND j.status = 'rendering'
        AND j.lease_token = s.lease_token AND j.deadline_at > clock_timestamp()
        AND (NOT ${job.platformManaged} OR j.native_render_until > clock_timestamp()))`),
  );
}

// Publish failure without releasing the independently persisted cleanup slot.
export function failRenderWithUnconfirmedCleanup(job: RenderLease) {
  return transaction(tx =>
    tx.$executeRaw(Prisma.sql`UPDATE analyst_render_job
    SET status = 'failed', lease_token = NULL, lease_until = NULL
    WHERE ${fenced(job)}`),
  );
}

export function finishRender(
  job: RenderLease,
  result:
    | { status: 'stale' | 'failed' }
    | { status: 'screenshot-ready'; evidence: RenderEvidence; pixels: Uint8Array },
) {
  return transaction(async tx => {
    // Serialize publication with lease recovery and concurrent settlement. Repeat the
    // wall-clock fence and the persisted task/revision checks in the publish statement.
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM analyst_render_job
      WHERE ${fenced(job)} FOR UPDATE`;
    let published = 0;
    if (rows.length && result.status === 'screenshot-ready') {
      const { evidence, pixels } = result;
      unpackEvidence(evidence, pixels);
      published =
        await tx.$executeRaw(Prisma.sql`UPDATE analyst_render_job SET status = 'screenshot-ready',
        receipt = ${JSON.stringify(evidence)}::jsonb, pixels = ${pixels},
        artifact_until = clock_timestamp() + CASE WHEN assistant_delivery THEN interval '60 seconds' ELSE interval '15 minutes' END,
        lease_token = NULL, lease_until = NULL
        WHERE ${fenced(job)} AND deadline_at > clock_timestamp()
        AND (${!job.platformManaged} OR native_render_until > clock_timestamp())
        AND EXISTS (SELECT 1 FROM analyst_task task JOIN ai_chat chat ON chat.chat_id = task.chat_id
          WHERE task.id = ${job.taskId}::uuid AND task.chat_id = ${job.chatId}::uuid
            AND task.user_id = ${job.userId}::uuid AND chat.user_id = task.user_id
            AND task.status IN ('running', 'awaiting_user', 'complete', 'blocked')
            AND task.expires_at > clock_timestamp())
        AND EXISTS (SELECT 1 FROM board WHERE board_id = ${job.boardId}::uuid AND revision = ${job.boardRevision})
        AND NOT EXISTS (SELECT 1 FROM jsonb_each_text(${JSON.stringify(job.analysisRevisions)}::jsonb) expected
          LEFT JOIN saved_analysis analysis ON analysis.analysis_id = expected.key::uuid
          WHERE analysis.revision IS DISTINCT FROM expected.value::integer)`);
      if (published) {
        await tx.$executeRaw(Prisma.sql`UPDATE analyst_render_slot SET phase = 'handoff',
          cleanup_required = false, lease_until = (
            SELECT LEAST(artifact_until, deadline_at, retain_until) FROM analyst_render_job
            WHERE id = ${job.id}::uuid)
          WHERE job_id = ${job.id}::uuid AND user_id = ${job.userId}::uuid
            AND lease_token = ${job.token}::uuid AND phase = 'render'`);
        return published;
      }
    }
    if (rows.length) {
      const status = result.status === 'screenshot-ready' ? 'stale' : result.status;
      published = await tx.$executeRaw(Prisma.sql`
        UPDATE analyst_render_job SET status = CASE
          WHEN ${job.platformManaged} AND native_render_until <= clock_timestamp() THEN 'failed'
          ELSE ${status} END, lease_token = NULL, lease_until = NULL
        WHERE ${fenced(job)}`);
    }
    // Cleanup is confirmed, but there is nothing to hand off. Release only this exact
    // attempt, even if its job row has already been deleted or lost publication authority.
    await tx.$executeRaw(Prisma.sql`DELETE FROM analyst_render_slot WHERE job_id = ${job.id}::uuid
      AND user_id = ${job.userId}::uuid AND lease_token = ${job.token}::uuid AND phase = 'render'`);
    return published;
  });
}

export function listChatRenders(userId: string, chatId: string, enabled: boolean) {
  return transaction(async tx => {
    const owned = await tx.aiChat.findFirst({
      where: { id: chatId, userId },
      select: { id: true },
    });
    if (!owned) return null;
    if (!enabled) return [];
    const rows = await tx.$queryRaw<Row[]>`
      SELECT id, user_id, chat_id, task_id, board_id, board_revision, analysis_revisions, expected_widgets,
        CASE WHEN ${expiredNativeRender} THEN 'failed'
          WHEN (status = 'screenshot-ready' AND inspection_until > clock_timestamp()) OR
          (status = 'delivery-pending' AND EXISTS (SELECT 1 FROM analyst_render_slot s
            WHERE s.job_id = analyst_render_job.id AND s.phase = 'inspect' AND s.lease_until > clock_timestamp()))
          THEN 'inspecting' WHEN status = 'delivery-pending' THEN 'failed' ELSE status END AS status,
        CASE
          WHEN status = 'screenshot-ready' THEN artifact_until <= clock_timestamp() OR
            deadline_at <= clock_timestamp()
          WHEN status IN ('queued', 'rendering') THEN deadline_at <= clock_timestamp()
          ELSE false END AS expired
      FROM analyst_render_job WHERE chat_id = ${chatId}::uuid AND user_id = ${userId}::uuid
        AND retain_until > clock_timestamp() ORDER BY created_at, id LIMIT ${MAX_USER_JOBS}`;
    return rows.map(row => ({
      ...readRenderTarget(row),
      id: row.id,
      status: row.status,
      expired: row.expired,
    }));
  });
}

export function invalidateRenderEvidence({
  id,
  userId,
  chatId,
}: {
  id: string;
  userId: string;
  chatId: string;
}) {
  return transaction(tx =>
    tx.$executeRaw(Prisma.sql`
    -- An invalidation stops publication immediately but cannot cancel a provider remotely.
    -- Keep any live inspection lease until the worker returns or the lease expires.
    UPDATE analyst_render_job SET status = 'stale', receipt = NULL, pixels = NULL,
      artifact_until = NULL, inspection_result = NULL
    WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND chat_id = ${chatId}::uuid
      AND status IN ('screenshot-ready', 'inspected', 'inspection-failed')`),
  );
}

const ready = (userId: string, chatId: string, id: string) => Prisma.sql`
  id = ${id}::uuid AND user_id = ${userId}::uuid AND chat_id = ${chatId}::uuid
  AND status = 'screenshot-ready' AND artifact_until > clock_timestamp()
  AND deadline_at > clock_timestamp() AND retain_until > clock_timestamp()`;

export function currentEvidenceStatus(userId: string, chatId: string, id: string) {
  return transaction(async tx => {
    const [row] = await tx.$queryRaw<{ status: VisualJobStatus }[]>(Prisma.sql`
      SELECT CASE WHEN ${expiredNativeRender} THEN 'failed'
        WHEN (status = 'screenshot-ready' AND inspection_until > clock_timestamp()) OR
        (status = 'delivery-pending' AND EXISTS (SELECT 1 FROM analyst_render_slot s
          WHERE s.job_id = analyst_render_job.id AND s.phase = 'inspect' AND s.lease_until > clock_timestamp()))
        THEN 'inspecting' WHEN status = 'delivery-pending' THEN 'failed' ELSE status END AS status
      FROM analyst_render_job WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
        AND chat_id = ${chatId}::uuid AND retain_until > clock_timestamp()
        AND (status <> 'screenshot-ready' OR (artifact_until > clock_timestamp()
          AND deadline_at > clock_timestamp()))`);
    return row?.status ?? 'stale';
  });
}

export function isReadyRender(userId: string, chatId: string, id: string) {
  return transaction(async tx => {
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM analyst_render_job WHERE ${ready(userId, chatId, id)}`;
    return rows.length === 1;
  });
}

export function takeAssistantRender(
  userId: string,
  chatId: string,
  id: string,
  signal: AbortSignal,
) {
  return transaction(async tx => {
    const [row] = await tx.$queryRaw<(Row & { receipt: unknown; pixels: Uint8Array })[]>`
      SELECT id, user_id, chat_id, task_id, board_id, board_revision, analysis_revisions, expected_widgets,
        receipt, pixels FROM analyst_render_job WHERE ${ready(userId, chatId, id)}
        AND assistant_delivery AND inspection_token IS NULL FOR UPDATE`;
    if (!row) return null;
    const [slot] = await tx.$queryRaw<
      { lease_token: string }[]
    >`SELECT lease_token FROM analyst_render_slot
      WHERE job_id = ${id}::uuid AND user_id = ${userId}::uuid AND phase = 'handoff'
        AND lease_until > clock_timestamp() FOR UPDATE`;
    signal.throwIfAborted();
    if (!slot) return null;
    await tx.$executeRaw(Prisma.sql`UPDATE analyst_render_job SET status = 'delivery-pending', receipt = NULL,
      pixels = NULL, artifact_until = NULL WHERE id = ${id}::uuid`);
    // Retain the user's admission while the model consumes the images in this bounded turn.
    await tx.$executeRaw(Prisma.sql`UPDATE analyst_render_slot SET phase = 'inspect',
      lease_until = clock_timestamp() + interval '5 minutes 10 seconds'
      WHERE job_id = ${id}::uuid AND lease_token = ${slot.lease_token}::uuid`);
    return {
      ...readRenderTarget(row),
      evidence: row.receipt as RenderEvidence,
      pixels: row.pixels,
      token: slot.lease_token,
    };
  });
}

export function renewAssistantRender(userId: string, id: string, token: string) {
  return transaction(tx =>
    tx.$executeRaw(Prisma.sql`UPDATE analyst_render_slot
    SET lease_until = clock_timestamp() + interval '5 minutes 10 seconds'
    WHERE job_id = ${id}::uuid AND user_id = ${userId}::uuid AND lease_token = ${token}::uuid
      AND phase = 'inspect' AND lease_until > clock_timestamp()`),
  );
}

export function releaseAssistantRender(
  userId: string,
  id: string,
  token: string,
  delivered: boolean,
) {
  return transaction(async tx => {
    const slot = Prisma.sql`job_id = ${id}::uuid AND user_id = ${userId}::uuid
      AND lease_token = ${token}::uuid AND phase = 'inspect'`;
    await tx.$executeRaw(Prisma.sql`UPDATE analyst_render_job SET status = CASE
      WHEN ${delivered} AND EXISTS (SELECT 1 FROM analyst_render_slot WHERE ${slot}
        AND lease_until > clock_timestamp()) THEN 'rendered' ELSE 'failed' END
      WHERE id = ${id}::uuid AND user_id = ${userId}::uuid AND status = 'delivery-pending'
      AND assistant_delivery AND EXISTS (SELECT 1 FROM analyst_render_slot WHERE ${slot})`);
    return tx.$executeRaw(Prisma.sql`DELETE FROM analyst_render_slot WHERE ${slot}`);
  });
}

export function readyRender(userId: string, chatId: string, id: string) {
  return transaction(async tx => {
    const [row] = await tx.$queryRaw<(Row & { receipt: unknown; pixels: Uint8Array })[]>`
      SELECT id, user_id, chat_id, task_id, board_id, board_revision, analysis_revisions, expected_widgets,
        receipt, pixels FROM analyst_render_job WHERE ${ready(userId, chatId, id)}`;
    return row ? { ...readRenderTarget(row), evidence: row.receipt, pixels: row.pixels } : null;
  });
}
