import { z } from 'zod';

export const BROWSER_CAPTURE_BODY_LIMIT = 8 * 1024 * 1024 + 4096;
const panel = z
  .object({
    width: z.union([z.literal(1440), z.literal(390)]),
    offset: z.number().int().min(0).max(6000),
    png: z.string().max(Math.ceil((1024 * 1024) / 3) * 4),
  })
  .strict();
export type BrowserCapturePanel = z.infer<typeof panel>;
export const browserCaptureSubmission = z.union([
  z.object({ failed: z.literal(true) }).strict(),
  z.object({ panels: z.array(panel).min(2).max(6) }).strict(),
]);
