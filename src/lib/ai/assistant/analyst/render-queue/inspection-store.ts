import { randomUUID } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import { aiReads } from '@/lib/ai/query';
import type { AssistantMessage } from '../../protocol';
import type { RestrictedReceipt } from '../deps';
import { currentRenderTargetInScope } from './authority';
import type { Observation } from './inspection-contract';
import {
  lockVisualAdmission,
  queueTransaction,
  readRenderTarget,
  type RenderTargetRow,
  type RenderEvidence,
} from './store';

/** Transfer the same user's handoff slot, or acquire it for eligible pre-upgrade evidence. */
export function claimInspection() {
  return queueTransaction(async tx => {
    await lockVisualAdmission(tx);
    const token = randomUUID();
    // A crash before dispatch can be retried once. After dispatch (even if the process
    // never got to send), or after exhausting attempts, recover for notification only.
    const [row] = await tx.$queryRaw<
      (RenderTargetRow & { id: string; settlement_only: boolean })[]
    >(Prisma.sql`
      WITH candidate AS (
        SELECT id, (inspection_dispatched OR inspection_attempts >= 2) AS settlement_only
        FROM analyst_render_job candidate_job
        WHERE status = 'screenshot-ready' AND NOT assistant_delivery AND artifact_until > clock_timestamp()
          AND deadline_at > clock_timestamp() AND retain_until > clock_timestamp()
          AND inspection_attempts < 3
          AND (inspection_until IS NULL OR inspection_until <= clock_timestamp())
          AND NOT EXISTS (SELECT 1 FROM analyst_render_slot s WHERE s.user_id = candidate_job.user_id
            AND NOT (s.phase = 'handoff' AND s.job_id = candidate_job.id))
        ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE analyst_render_job job SET inspection_token = ${token}::uuid,
        inspection_until = clock_timestamp() + interval '95 seconds',
        inspection_attempts = inspection_attempts + 1
      FROM candidate WHERE job.id = candidate.id
      RETURNING job.id, user_id, chat_id, task_id, board_id, board_revision, analysis_revisions,
        expected_widgets, candidate.settlement_only`);
    if (!row) return null;
    const changed = await tx.$executeRaw(Prisma.sql`
      INSERT INTO analyst_render_slot (job_id, user_id, lease_token, lease_until, phase)
      SELECT id, user_id, inspection_token, inspection_until, 'inspect'
      FROM analyst_render_job WHERE id = ${row.id}::uuid
      ON CONFLICT (job_id) DO UPDATE SET lease_token = EXCLUDED.lease_token,
        lease_until = EXCLUDED.lease_until, phase = 'inspect'
        WHERE analyst_render_slot.phase = 'handoff' AND analyst_render_slot.user_id = EXCLUDED.user_id`);
    if (changed !== 1) throw new Error('inspection_slot_unavailable');
    return { ...readRenderTarget(row), id: row.id, token, settlementOnly: row.settlement_only };
  });
}

export type InspectionLease = NonNullable<Awaited<ReturnType<typeof claimInspection>>>;

const owned = (job: InspectionLease) => Prisma.sql`
  id = ${job.id}::uuid AND user_id = ${job.userId}::uuid AND chat_id = ${job.chatId}::uuid
  AND task_id = ${job.taskId}::uuid AND inspection_token = ${job.token}::uuid
  AND inspection_until > clock_timestamp()
  AND EXISTS (SELECT 1 FROM analyst_render_slot s WHERE s.job_id = analyst_render_job.id
    AND s.phase = 'inspect' AND s.lease_token = ${job.token}::uuid AND s.lease_until > clock_timestamp())`;
// Leave enough time for the provider deadline without relying on a synchronized worker clock.
const eligible = (job: InspectionLease, minimumSeconds = 0) => Prisma.sql`${owned(job)}
  AND status = 'screenshot-ready' AND LEAST(inspection_until, artifact_until, deadline_at, retain_until)
    > clock_timestamp() + ${minimumSeconds}::integer * interval '1 second'`;

export function readInspectionEvidence(job: InspectionLease) {
  return queueTransaction(async tx => {
    const [row] = await tx.$queryRaw<{ receipt: RenderEvidence; pixels: Uint8Array }[]>(Prisma.sql`
      SELECT receipt, pixels FROM analyst_render_job WHERE ${eligible(job)} AND NOT inspection_dispatched`);
    return row;
  });
}

/** Commit the one allowed external dispatch before releasing bytes to the transport. */
export function startInspectionDispatch(job: InspectionLease) {
  return queueTransaction(tx =>
    tx.$executeRaw(Prisma.sql`
    UPDATE analyst_render_job SET inspection_dispatched = true
    WHERE ${eligible(job, 65)} AND NOT inspection_dispatched AND NOT ${job.settlementOnly}`),
  );
}

export function ownsDispatchedInspection(job: InspectionLease) {
  return queueTransaction(async tx => {
    const [row] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM analyst_render_job WHERE ${eligible(job, 62)} AND inspection_dispatched`);
    return !!row;
  });
}

// End only the exact attempt after transport returned (or no call was made). Keep
// a handoff if valid evidence still awaits bounded recovery; never lose per-user ordering.
export function releaseInspection(job: InspectionLease) {
  return queueTransaction(async tx => {
    await lockVisualAdmission(tx);
    const changed = await tx.$executeRaw(Prisma.sql`
      UPDATE analyst_render_slot s SET phase = 'handoff',
        lease_until = LEAST(j.artifact_until, j.deadline_at, j.retain_until)
      FROM analyst_render_job j WHERE j.id = s.job_id AND j.status = 'screenshot-ready'
        AND j.inspection_attempts < 3
        AND LEAST(j.artifact_until, j.deadline_at, j.retain_until) > clock_timestamp()
        AND s.job_id = ${job.id}::uuid AND s.lease_token = ${job.token}::uuid AND s.phase = 'inspect'`);
    if (!changed)
      await tx.$executeRaw(Prisma.sql`
      DELETE FROM analyst_render_slot WHERE job_id = ${job.id}::uuid
        AND lease_token = ${job.token}::uuid AND phase = 'inspect'`);
  });
}

export type InspectionResult =
  | { status: 'stale' | 'inspection-failed' }
  | { status: 'inspected'; receipt: RestrictedReceipt; observations: Observation[] };

function resultMessage(job: InspectionLease, result: InspectionResult) {
  const prefix = `Visual inspection of board revision ${job.boardRevision}`;
  let text = `${prefix} could not be completed. The screenshots were not visually verified.`;
  if (result.status === 'inspected') {
    const issues = result.observations.filter(item => item.issue !== 'none');
    const observed = issues.length
      ? `reported ${issues.length} issue observation(s): ${[...new Set(issues.map(item => item.issue.replaceAll('_', ' ')))].join(', ')}.`
      : 'reported no issues in the captured screenshots.';
    text = `${prefix} ${observed} Inspected ${result.receipt.views.length} screenshot(s), including desktop and narrow views. This result describes only the captured revision.`;
  }
  return {
    id: job.id,
    role: 'assistant',
    status: 'done',
    createdAt: new Date().toISOString(),
    parts: [
      { type: 'text', id: job.id, text },
      { type: 'link', id: `${job.id}-board`, label: 'Open board', href: `/boards/${job.boardId}` },
    ],
  } satisfies AssistantMessage;
}

export async function finishInspection(
  job: InspectionLease,
  result: InspectionResult,
  signal: AbortSignal,
) {
  // Retry only the rolled-back DB transaction, never the external provider dispatch.
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await settleInspection(job, result, signal);
    } catch (error) {
      const conflict =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === 'P2034' || (error.code === 'P2010' && error.meta?.code === '40001'));
      if (!conflict || attempt >= 2) throw error;
    }
  }
}

function settleInspection(job: InspectionLease, result: InspectionResult, signal: AbortSignal) {
  return queueTransaction(async tx => {
    signal.throwIfAborted();
    // Lock the same task and revision rows so concurrent updates cannot slip in between
    // authorization and publication. The serializable transaction also keeps ACL reads
    // and the originating chat write in the same database decision.
    const [task] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM analyst_task WHERE id = ${job.taskId}::uuid FOR SHARE`);
    const [row] = await tx.$queryRaw<
      { eligible: boolean; inspection_dispatched: boolean }[]
    >(Prisma.sql`
      SELECT (${eligible(job)}) AS eligible, inspection_dispatched
      FROM analyst_render_job WHERE ${owned(job)} FOR UPDATE`);
    if (!row) return 0;
    const stale = () =>
      tx.$executeRaw(Prisma.sql`
      UPDATE analyst_render_job SET status = 'stale', receipt = NULL, pixels = NULL,
        artifact_until = NULL, inspection_result = NULL, inspection_token = NULL, inspection_until = NULL
      WHERE ${owned(job)}`);
    if (!task || !row.eligible || result.status === 'stale') return stale();
    if (result.status === 'inspected' && (!row.inspection_dispatched || job.settlementOnly))
      return 0;
    await tx.$queryRaw(Prisma.sql`SELECT analysis_id FROM saved_analysis WHERE analysis_id IN (
      SELECT key::uuid FROM jsonb_each(${JSON.stringify(job.analysisRevisions)}::jsonb)
    ) ORDER BY analysis_id FOR SHARE`);
    await tx.$queryRaw(
      Prisma.sql`SELECT board_id FROM board WHERE board_id = ${job.boardId}::uuid FOR SHARE`,
    );
    const context = { tx, signal, closed: false, deadline: Date.now() + 6000 };
    const current = await aiReads
      .run(context, () => currentRenderTargetInScope(job))
      .finally(() => {
        context.closed = true;
      });
    signal.throwIfAborted();
    if (!current) return stale();
    // Retain the server-validated evidence bindings and issue categories, never model prose or
    // PNGs. Kept for the job's existing retention window; the revision-scoped message outlives it.
    const evidence =
      result.status === 'inspected'
        ? JSON.stringify({
            receipt: result.receipt,
            observations: result.observations.map(({ hash, widgetId, issue }) => ({
              hash,
              widgetId,
              issue,
            })),
          })
        : null;
    const changed = await tx.$executeRaw(Prisma.sql`
      UPDATE analyst_render_job SET status = ${result.status}, inspection_result = ${evidence}::jsonb,
        receipt = NULL, pixels = NULL, artifact_until = NULL, inspection_token = NULL, inspection_until = NULL
      WHERE ${eligible(job)} AND EXISTS (SELECT 1 FROM analyst_task
        WHERE id = ${job.taskId}::uuid AND expires_at > clock_timestamp())`);
    if (!changed) return stale();
    const message = resultMessage(job, result);
    const chat = await tx.aiChat.updateMany({
      where: { id: job.chatId, userId: job.userId },
      data: { updatedAt: new Date() },
    });
    if (!chat.count) throw new Error('inspection_chat_missing');
    // The status transition and deterministic message ID commit together. Do not touch pi_session.
    await tx.aiChatMessage.create({
      data: { id: message.id, chatId: job.chatId, role: 'assistant', content: message },
    });
    signal.throwIfAborted();
    return changed;
  }, Prisma.TransactionIsolationLevel.Serializable);
}
