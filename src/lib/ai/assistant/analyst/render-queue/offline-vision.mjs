// Positively gated by the built synthetic fixture receipt and database marker. No network.
import { validateImage } from '../../../../analyst-verifier/images.mjs';

const boardWidgets = Array.from({ length: 12 }, (_, i) => `w${i + 1}`);

function fullBoard(panels) {
  if (panels.length < 2 || panels.length > 6) return false;
  const offsets = new Map([
    [1440, []],
    [390, []],
  ]);
  for (const { view } of panels) {
    const { width, height } = view.viewport;
    const seen = offsets.get(width);
    if (
      !seen ||
      height !== (width === 1440 ? 1000 : 844) ||
      !Number.isInteger(view.offset) ||
      view.offset < 0 ||
      seen.includes(view.offset) ||
      view.widgets.length !== boardWidgets.length ||
      !boardWidgets.every(id => view.widgets.some(widget => widget.id === id))
    )
      return false;
    seen.push(view.offset);
  }
  return (
    [...offsets.values()].every(seen => seen.includes(0)) &&
    new Set(panels.map(({ view }) => view.hash)).size === panels.length
  );
}

export function inspectOffline(panels, signal, profile = 'single-card') {
  signal.throwIfAborted();
  // Independently assert the exact known fixture; never infer the profile from the receipt.
  const singleCard = () =>
    !(
      panels.length !== 2 ||
      panels[0].view.viewport.width !== 1440 ||
      panels[1].view.viewport.width !== 390 ||
      panels.some(
        ({ view }) =>
          view.offset !== 0 || view.widgets.length !== 1 || view.widgets[0].id !== 'w1',
      )
    );
  const complete =
    profile === '12-widget' ? fullBoard(panels) : profile === 'single-card' && singleCard();
  if (
    !complete ||
    panels.some(({ view, image }) => validateImage(image.bytes, image.mime) !== view.hash)
  )
    throw new Error('unexpected_offline_vision_input');
  const widgets = profile === '12-widget' ? boardWidgets : ['w1'];
  return {
    observations: panels.flatMap(({ view }) =>
      widgets.map(widgetId => ({
        hash: view.hash,
        widgetId,
        issue: 'none',
        note: 'Synthetic transport fixture, not a visual judgment',
      })),
    ),
  };
}
