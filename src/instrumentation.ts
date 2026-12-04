import { PHASE_PRODUCTION_BUILD } from 'next/constants';
import { getAppSecret } from './lib/app-secret';

export async function register() {
  // Deployment secrets are runtime-only. Visual capture runs in the requesting browser.
  if (process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD) return;
  getAppSecret();
}
