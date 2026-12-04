/** Server-side opt-ins. Missing or unrecognized values keep new analyst features off. */
export function isAnalystEnabled(): boolean {
  return process.env.AI_ANALYST_ENABLED === 'true';
}

/** Visual checks require explicit opt-in. */
export function isAnalystVerifierEnabled(): boolean {
  return process.env.AI_ANALYST_VERIFIER_ENABLED === 'true';
}

export function isAnalystBrowserCaptureEnabled(): boolean {
  return isAnalystRenderQueueEnabled() && isAnalystVerifierEnabled();
}

/** Explicit opt-in while the legacy in-turn verifier remains available for rollback. */
export function isAnalystRenderQueueEnabled(): boolean {
  return isAnalystEnabled() && process.env.AI_ANALYST_RENDER_QUEUE_ENABLED === 'true';
}
