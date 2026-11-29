import type { InspectionPanel } from './inspection-provider';

export function inspectOffline(
  panels: InspectionPanel[],
  signal: AbortSignal,
  profile?: 'single-card' | '12-widget',
): unknown;
