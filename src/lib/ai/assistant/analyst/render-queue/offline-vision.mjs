// Positively gated by the built synthetic fixture receipt and database marker. No network.
import { validateImage } from '../../../../analyst-verifier/images.mjs';

export function inspectOffline(panels, signal) {
  signal.throwIfAborted();
  // Independent fixture assertion: exactly the known card, desktop plus narrow, not a
  // generic echo that can return a positive result for partial or mismatched evidence.
  if (
    panels.length !== 2 ||
    panels[0].view.viewport.width !== 1440 ||
    panels[1].view.viewport.width !== 390 ||
    panels.some(
      ({ view, image }) =>
        view.offset !== 0 ||
        view.widgets.length !== 1 ||
        view.widgets[0].id !== 'w1' ||
        validateImage(image.bytes, image.mime) !== view.hash,
    )
  )
    throw new Error('unexpected_offline_vision_input');
  return {
    observations: panels.map(({ view }) => ({
      hash: view.hash,
      widgetId: 'w1',
      issue: 'none',
      note: 'Synthetic transport fixture, not a visual judgment',
    })),
  };
}
