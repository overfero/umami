BEGIN;

CREATE TABLE "analyst_render_config" (
    "id" INTEGER PRIMARY KEY CHECK ("id" = 1),
    "max_active" INTEGER NOT NULL DEFAULT 2 CHECK ("max_active" BETWEEN 1 AND 8)
);
INSERT INTO "analyst_render_config" ("id") VALUES (1);

-- Lifetime is that of an attempt, not its chat, task, user or job. Their removal
-- revokes authority but must not give another worker this capacity during cleanup.
CREATE TABLE "analyst_render_slot" (
    "job_id" UUID PRIMARY KEY,
    "user_id" UUID NOT NULL UNIQUE,
    "lease_token" UUID NOT NULL,
    "lease_until" TIMESTAMPTZ(6) NOT NULL
);

-- All Ticket 01 workers must be stopped before migration. Preserve any leases
-- left after stopping them so an orphaned attempt still counts until recovery.
INSERT INTO "analyst_render_slot" ("job_id", "user_id", "lease_token", "lease_until")
SELECT "id", "user_id", "lease_token", "lease_until"
FROM "analyst_render_job" WHERE "status" = 'rendering' AND "lease_until" > clock_timestamp();

COMMIT;
