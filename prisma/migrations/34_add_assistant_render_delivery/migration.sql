ALTER TABLE analyst_render_job
  ADD COLUMN assistant_delivery BOOLEAN NOT NULL DEFAULT false,
  DROP CONSTRAINT analyst_render_job_status_check,
  ADD CONSTRAINT analyst_render_job_status_check CHECK (status IN (
    'queued', 'rendering', 'screenshot-ready', 'delivery-pending', 'rendered', 'inspected', 'inspection-failed', 'stale', 'failed'
  ));
