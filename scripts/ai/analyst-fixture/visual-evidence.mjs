// Acceptance assertion for the owned fixture DB only. Never log the input, raw receipt, or PNGs.
export function completeDockerFreeEvidence(json) {
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return false;
  }
  const { receipt, observations, dispatched, attempts, pixelsCleared, rawReceiptCleared } =
    data ?? {};
  const views = receipt?.views;
  if (
    dispatched !== true ||
    attempts !== 1 ||
    pixelsCleared !== true ||
    rawReceiptCleared !== true ||
    receipt?.boardRevision !== 1 ||
    receipt.status !== 'rendered_not_inspected' ||
    !Array.isArray(views) ||
    views.length < 2 ||
    views.length > 6 ||
    !Array.isArray(observations) ||
    observations.length !== views.length * 12
  )
    return false;
  // Use fixture-known IDs, not just receipt counts. Verify every (specific panel hash, widget)
  // pair was settled exactly once. The receipt is retained but the original PNGs are not.
  const ids = Array.from({ length: 12 }, (_, index) => `w${index + 1}`);
  const widths = new Set();
  const hashes = new Set();
  const coverage = new Set();
  for (const view of views) {
    const { width, height } = view?.viewport ?? {};
    if (
      !((width === 1440 && height === 1000) || (width === 390 && height === 844)) ||
      !/^[a-f0-9]{64}$/.test(view.hash ?? '') ||
      hashes.has(view.hash) ||
      !Array.isArray(view.widgets) ||
      view.widgets.length !== 12 ||
      !ids.every(id => view.widgets.some(widget => widget?.id === id))
    )
      return false;
    hashes.add(view.hash);
    if (view.offset === 0) widths.add(width);
    for (const id of ids) coverage.add(`${view.hash}:${id}`);
  }
  return (
    widths.size === 2 &&
    observations.every(
      row => row?.issue === 'none' && coverage.delete(`${row.hash}:${row.widgetId}`),
    ) &&
    coverage.size === 0
  );
}
