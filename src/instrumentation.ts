import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { getAppSecret } from './lib/app-secret';

export async function register() {
  // Deployment secrets and background work are runtime-only, not build-time hooks.
  if (process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD) return;
  getAppSecret();
  if (process.env.NEXT_RUNTIME === 'nodejs' && process.env.NODE_ENV === 'production') {
    if (process.env.AI_ANALYST_RENDER_WORKER_ENABLED === 'true') {
      const { bootRenderWorker } = await import('./lib/ai/assistant/analyst/render-queue/worker');
      bootRenderWorker();
    }
    if (process.env.AI_ANALYST_INSPECTION_WORKER_ENABLED === 'true') {
      const { bootInspectionWorker } = await import(
        './lib/ai/assistant/analyst/render-queue/inspection-worker'
      );
      bootInspectionWorker();
    }
  }
}
