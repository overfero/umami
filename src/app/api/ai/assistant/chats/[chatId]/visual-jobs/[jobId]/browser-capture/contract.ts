import { z } from 'zod';
import { defineOperation } from '@/openapi/operation';
import { jsonResponse } from '@/openapi/schemas';
import { browserCaptureSubmission } from '@/lib/ai/assistant/analyst/render-queue/browser-capture-contract';

const path = '/api/ai/assistant/chats/{chatId}/visual-jobs/{jobId}/browser-capture';
const requestParams = { path: z.object({ chatId: z.uuid(), jobId: z.uuid() }) };
const rejected = jsonResponse(
  z.null(),
  'Capture is unavailable, no longer authorized, or invalid.',
);
const errors = { 401: rejected, 404: rejected, 409: rejected, 422: rejected };
export const operations = [
  defineOperation({
    method: 'post',
    path,
    audience: 'internal',
    auth: 'bearer',
    operation: {
      operationId: 'startAiAssistantBrowserCapture',
      summary: 'Claim a private browser capture and prepare its revision-bound canvas',
      requestParams,
      responses: {
        200: jsonResponse(
          z.object({
            scope: z.record(z.string(), z.unknown()),
            widgets: z.array(z.record(z.string(), z.unknown())),
          }),
        ),
        ...errors,
      },
    },
  }),
  defineOperation({
    method: 'put',
    path,
    audience: 'internal',
    auth: 'bearer',
    operation: {
      operationId: 'uploadAiAssistantBrowserCapture',
      summary: 'Submit bounded PNG panels to an owned browser capture',
      requestParams,
      requestBody: { content: { 'application/json': { schema: browserCaptureSubmission } } },
      responses: { 200: jsonResponse(z.object({ ok: z.literal(true) })), ...errors },
    },
  }),
] as const;
