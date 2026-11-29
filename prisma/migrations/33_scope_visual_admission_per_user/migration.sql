BEGIN;

-- Stop and drain all older render/inspection workers before migrating. Old workers
-- do not participate in the per-user handoff and expire slots without these fences.
ALTER TABLE analyst_render_slot
  ADD COLUMN phase VARCHAR(12) NOT NULL DEFAULT 'render',
  ADD COLUMN cleanup_required BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT analyst_visual_slot_phase_check CHECK (phase IN ('render', 'handoff', 'inspect')),
  ADD CONSTRAINT analyst_visual_slot_cleanup_check CHECK (NOT cleanup_required OR phase = 'render');

-- Fail safe for any remaining pre-upgrade render claims: the old schema did not
-- record which backend owned them. Require independent teardown before release.
UPDATE analyst_render_slot SET cleanup_required = true;

-- A deleted legacy inspection has no recoverable token, so drain all old provider
-- calls and stop their workers before starting any new worker. A legacy
-- inspection and a render could overlap for one user; upgrading during a live inspection
-- is refused rather than picking one of their tokens and silently losing the other.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM analyst_render_job WHERE inspection_until > clock_timestamp()) THEN
    RAISE EXCEPTION 'Drain old visual inspection leases before applying migration 33';
  END IF;
END $$;

DROP TABLE analyst_render_config;
COMMIT;
