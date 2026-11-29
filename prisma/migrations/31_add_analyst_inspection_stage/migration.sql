-- Keep the render lease/admission and artifact constraints unchanged. The inspection lease
-- applies after the render lease has been released; during inspection the artifact remains ready.
ALTER TABLE "analyst_render_job"
    DROP CONSTRAINT "analyst_render_job_status_check",
    ADD CONSTRAINT "analyst_render_job_status_check" CHECK ("status" IN (
        'queued', 'rendering', 'screenshot-ready', 'inspected', 'inspection-failed', 'stale', 'failed'
    )),
    ADD COLUMN "inspection_token" UUID,
    ADD COLUMN "inspection_until" TIMESTAMPTZ(6),
    ADD COLUMN "inspection_attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("inspection_attempts" BETWEEN 0 AND 3),
    ADD COLUMN "inspection_dispatched" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "inspection_result" JSONB,
    ADD CONSTRAINT "analyst_inspection_result_check" CHECK (
        ("inspection_result" IS NOT NULL) = ("status" = 'inspected')
    ),
    ADD CONSTRAINT "analyst_inspection_lease_check" CHECK (
        ("inspection_token" IS NULL) = ("inspection_until" IS NULL)
        AND ("inspection_token" IS NULL OR "status" IN ('screenshot-ready', 'stale'))
    );
