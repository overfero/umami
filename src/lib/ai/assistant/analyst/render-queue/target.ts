import { z } from 'zod';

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

export type RenderTarget = {
  boardId: string;
  boardRevision: number;
  analysisRevisions: z.infer<typeof analysisRevisionsSchema>;
  expectedWidgets: z.infer<typeof expectedWidgetsSchema>;
};
