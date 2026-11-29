import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { SavedAnalysis } from '@/generated/prisma/client';
import { getAiQueryScope, withAiRead } from '@/lib/ai/query';
import { normalizeDefinition } from '@/lib/analyst/definition';
import { getResolvedComponentEntity } from '@/lib/boards';
import type { Auth, BoardParameters } from '@/lib/types';
import { canViewWebsiteSection } from '@/permissions';
import { canViewAnalysis } from '@/permissions/analysis';
import { canViewBoard } from '@/permissions/board';
import { canViewWebsite } from '@/permissions/website';
import { getBoard } from '@/queries/prisma/board';
import { getUser } from '@/queries/prisma/user';
import { getWebsite } from '@/queries/prisma/website';
import type { TaskScope } from '../task';

export const expectedWidgetsSchema = z
  .array(
    z.object({
      id: z.string().min(1).max(100),
      definitionHash: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  )
  .min(1)
  .max(20);
export const analysisRevisionsSchema = z.record(z.uuid(), z.number().int().positive());

export function nativeDefinitionHash(type: string, entityId: string, props: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        type,
        entityId,
        datePolicy: 'default-UTC',
        props,
      }),
    )
    .digest('hex');
}

export type RenderTarget = NonNullable<Awaited<ReturnType<typeof captureTarget>>>;

// The caller's share token, cached role, or model-provided widget ids are never render authority.
// This runs on the primary, in the existing bounded read-only AI scope (not the read replica).
async function captureTarget(userId: string, boardId: string) {
  const user = await getUser(userId);
  if (!user) return null;
  const auth: Auth = { user: { ...user, isAdmin: user.role === 'admin' } };
  const board = await getBoard(boardId);
  if (!board || !(await canViewBoard(auth, board.id))) return null;
  const columns = ((board.parameters as BoardParameters)?.rows ?? []).flatMap(
    row => row.columns ?? [],
  );
  if (
    columns.length < 1 ||
    columns.length > 20 ||
    new Set(columns.map(w => w.id)).size !== columns.length
  )
    return null;
  const ids = new Set<string>();
  for (const { component } of columns) {
    if (component?.type === 'WebsiteMetricsBar') continue;
    if (
      component?.type !== 'AnalysisWidget' ||
      !z.uuid().safeParse(component.props?.analysisId).success
    )
      return null;
    ids.add(component.props.analysisId);
  }
  // Keep the existing verifier capability requirement (at least one bound saved analysis).
  if (!ids.size) return null;
  const saved: SavedAnalysis[] = await getAiQueryScope()!.tx.savedAnalysis.findMany({
    where: { id: { in: [...ids] } },
  });
  const analyses = new Map(saved.map(row => [row.id, row]));
  const analysisRevisions: Record<string, number> = {};
  for (const id of ids) {
    const analysis = analyses.get(id);
    if (!analysis || !(await canViewAnalysis(auth, analysis))) return null;
    const definition = normalizeDefinition(analysis.definition);
    const websiteId = definition.source.websiteId;
    const website = await getWebsite(websiteId);
    if (!website || website.deletedAt || !(await canViewWebsite(auth, websiteId))) return null;
    analysisRevisions[id] = analysis.revision;
  }
  const expectedWidgets = [];
  for (const { id, component } of columns) {
    if (!component) return null;
    if (component.type === 'WebsiteMetricsBar') {
      const { entityId, entityType } = getResolvedComponentEntity(
        {
          type: board.type,
          parameters: board.parameters as BoardParameters,
        },
        component,
      );
      const props = component.props ?? {};
      if (
        entityType !== 'website' ||
        !entityId ||
        Object.keys(props).some(k => k !== 'compareMode') ||
        (props.compareMode !== undefined && typeof props.compareMode !== 'boolean')
      )
        return null;
      const website = await getWebsite(entityId);
      if (
        !website ||
        website.deletedAt ||
        !(await canViewWebsiteSection(auth, entityId, ['overview', 'compare']))
      )
        return null;
      expectedWidgets.push({
        id,
        definitionHash: nativeDefinitionHash(component.type, entityId, props),
      });
    } else {
      const analysis = analyses.get(component.props?.analysisId);
      if (!analysis) return null;
      expectedWidgets.push({ id, definitionHash: analysis.definitionHash });
    }
  }
  const widgets = expectedWidgetsSchema.safeParse(expectedWidgets);
  return widgets.success
    ? {
        boardId: board.id,
        boardRevision: board.revision,
        analysisRevisions,
        expectedWidgets: widgets.data,
      }
    : null;
}

export function captureRenderTarget(userId: string, boardId: string, signal: AbortSignal) {
  return withAiRead(() => captureTarget(userId, boardId), signal);
}

/** A background grant survives turn settlement, not task cancellation/deletion/expiry. */
export function currentRenderTarget(job: TaskScope & RenderTarget, signal: AbortSignal) {
  return withAiRead(() => currentRenderTargetInScope(job), signal);
}

/** Reuse the same authority checks inside the short primary settlement transaction. */
export async function currentRenderTargetInScope(job: TaskScope & RenderTarget) {
  const scope = { userId: job.userId, chatId: job.chatId };
  const task = await getAiQueryScope()!.tx.analystTask.findFirst({
    where: {
      id: job.taskId,
      ...scope,
      chat: { userId: job.userId },
      status: { in: ['running', 'awaiting_user', 'complete', 'blocked'] },
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (!task) return false;
  const latest = await captureTarget(job.userId, job.boardId);
  if (!latest || latest.boardRevision !== job.boardRevision) return false;
  const keys = Object.keys(latest.analysisRevisions);
  if (
    keys.length !== Object.keys(job.analysisRevisions).length ||
    keys.some(key => latest.analysisRevisions[key] !== job.analysisRevisions[key])
  )
    return false;
  return (
    latest.expectedWidgets.length === job.expectedWidgets.length &&
    latest.expectedWidgets.every((widget, index) => {
      const expected = job.expectedWidgets[index];
      return widget.id === expected.id && widget.definitionHash === expected.definitionHash;
    })
  );
}
