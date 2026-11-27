CREATE TABLE "analyst_render_job" (
    "id" UUID NOT NULL PRIMARY KEY,
    "user_id" UUID NOT NULL REFERENCES "user"("user_id") ON DELETE CASCADE ON UPDATE CASCADE,
    "chat_id" UUID NOT NULL REFERENCES "ai_chat"("chat_id") ON DELETE CASCADE ON UPDATE CASCADE,
    "task_id" UUID NOT NULL REFERENCES "analyst_task"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "board_id" UUID NOT NULL,
    "board_revision" INTEGER NOT NULL CHECK ("board_revision" > 0),
    "analysis_revisions" JSONB NOT NULL,
    "expected_widgets" JSONB NOT NULL,
    "status" VARCHAR(20) NOT NULL CHECK ("status" IN ('queued', 'rendering', 'screenshot-ready', 'stale', 'failed')),
    "attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("attempts" BETWEEN 0 AND 2),
    "lease_token" UUID,
    "lease_until" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deadline_at" TIMESTAMPTZ(6) NOT NULL,
    "retain_until" TIMESTAMPTZ(6) NOT NULL,
    "artifact_until" TIMESTAMPTZ(6),
    "receipt" JSONB,
    "pixels" BYTEA,
    CHECK (("lease_token" IS NOT NULL AND "lease_until" IS NOT NULL) = ("status" = 'rendering')),
    CHECK (("pixels" IS NOT NULL AND "receipt" IS NOT NULL AND "artifact_until" IS NOT NULL) = ("status" = 'screenshot-ready')),
    CHECK ("pixels" IS NULL OR octet_length("pixels") BETWEEN 1 AND 6291456)
);
CREATE INDEX "analyst_render_job_user_id_chat_id_idx" ON "analyst_render_job"("user_id", "chat_id");
CREATE INDEX "analyst_render_job_chat_id_idx" ON "analyst_render_job"("chat_id");
CREATE INDEX "analyst_render_job_task_id_idx" ON "analyst_render_job"("task_id");
CREATE INDEX "analyst_render_job_retain_until_idx" ON "analyst_render_job"("retain_until");
