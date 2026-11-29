import { z } from 'zod';
import { VISUAL_JOB_STATUSES } from '@/lib/ai/assistant/protocol';
import { defineOperation } from '@/openapi/operation';
import { apiErrorSchema, jsonResponse } from '@/openapi/schemas';

const error = jsonResponse(z.object({ error: z.string() }), 'Request rejected.');
const unauthorized = jsonResponse(
  z.union([apiErrorSchema, z.object({ error: z.string() })]),
  'Unauthorized.',
);
export const operations = [
  defineOperation({
    method: 'get',
    path: '/api/ai/assistant/chats/{chatId}/visual-jobs',
    audience: 'internal',
    auth: 'bearer',
    operation: {
      operationId: 'getAiAssistantChatVisualJobs',
      summary: 'Poll visual check status for an owned assistant chat (no screenshots or receipts)',
      requestParams: { path: z.object({ chatId: z.uuid() }) },
      responses: {
        200: jsonResponse(
          z.array(z.object({ id: z.uuid(), status: z.enum(VISUAL_JOB_STATUSES) })).max(8),
        ),
        401: unauthorized,
        403: jsonResponse(apiErrorSchema, 'Forbidden.'),
        404: error,
        503: error,
      },
    },
  }),
] as const;
