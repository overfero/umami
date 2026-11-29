import { z } from 'zod';
import type { RestrictedReceipt } from '../deps';

export const INSPECTION_ISSUES = [
  'none',
  'label',
  'chart_type',
  'axes',
  'date_timezone',
  'units',
  'missing',
  'error',
  'clipping',
  'narrow_layout',
] as const;

export const observationSchema = z.strictObject({
  widgetId: z.string().min(1).max(64),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  issue: z.enum(INSPECTION_ISSUES),
  note: z.string().max(500),
});
export const observationsSchema = z.array(observationSchema).min(1).max(72);
export type Observation = z.infer<typeof observationSchema>;

type View = { hash: string; widgets: { id: string }[] };

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const receiptSchema = z.strictObject({
  boardId: z.uuid(),
  boardRevision: z.number().int().positive(),
  analysisRevisions: z.record(z.uuid(), z.number().int().positive()),
  completedAt: z.iso.datetime(),
  status: z.literal('rendered_not_inspected'),
  errors: z.array(z.never()).length(0),
  views: z
    .array(
      z.strictObject({
        viewport: z.strictObject({ width: z.number().int(), height: z.number().int() }),
        hash: sha256,
        offset: z.number().int().nonnegative(),
        widgets: z
          .array(
            z.strictObject({
              id: z.string().min(1).max(64),
              state: z.enum(['rendered', 'empty']),
              executionId: z.uuid(),
              definitionHash: sha256,
            }),
          )
          .min(1)
          .max(12),
      }),
    )
    .min(2)
    .max(6),
});

type Target = {
  boardId: string;
  boardRevision: number;
  analysisRevisions: Record<string, number>;
  expectedWidgets: { id: string; definitionHash: string }[];
};

/** The restricted renderer established layout coverage. Recheck the persisted bindings before
 * spending image budget, including the full widget set and stable execution IDs across panels. */
export function inspectionReceipt(target: Target, evidence: unknown): RestrictedReceipt {
  const receipt = receiptSchema.parse(evidence);
  const { views, analysisRevisions } = receipt;
  const expected = new Map(target.expectedWidgets.map(w => [w.id, w.definitionHash]));
  const executions = new Map(views[0].widgets.map(w => [w.id, w.executionId]));
  if (
    receipt.boardId !== target.boardId ||
    receipt.boardRevision !== target.boardRevision ||
    Object.keys(analysisRevisions).length !== Object.keys(target.analysisRevisions).length ||
    Object.entries(analysisRevisions).some(
      ([id, revision]) => target.analysisRevisions[id] !== revision,
    ) ||
    new Set(views.map(view => view.hash)).size !== views.length ||
    ![1440, 390].every(width =>
      views.some(view => view.viewport.width === width && view.offset === 0),
    ) ||
    views.reduce((count, view) => count + view.widgets.length, 0) > 72 ||
    views.some(
      view =>
        !(
          (view.viewport.width === 1440 && view.viewport.height === 1000) ||
          (view.viewport.width === 390 && view.viewport.height === 844)
        ) ||
        view.widgets.length !== expected.size ||
        new Set(view.widgets.map(w => w.id)).size !== expected.size ||
        view.widgets.some(
          w => expected.get(w.id) !== w.definitionHash || executions.get(w.id) !== w.executionId,
        ),
    )
  )
    throw new Error('incomplete_render_coverage');
  return { ...receipt, errors: [] };
}

/** The response may report issues, but it cannot omit, add or duplicate evidence. */
export function inspectionObservations(views: View[], response: unknown) {
  const { observations } = z.strictObject({ observations: observationsSchema }).parse(response);
  const key = (hash: string, id: string) => JSON.stringify([hash, id]);
  const expected = new Set(views.flatMap(view => view.widgets.map(w => key(view.hash, w.id))));
  if (
    new Set(views.map(view => view.hash)).size !== views.length ||
    observations.length !== expected.size ||
    observations.some(item => !expected.delete(key(item.hash, item.widgetId)))
  )
    throw new Error('incomplete_inspection_coverage');
  return observations;
}
