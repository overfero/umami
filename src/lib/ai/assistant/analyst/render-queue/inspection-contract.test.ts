import { expect, test } from 'vitest';
import { inspectionObservations, inspectionReceipt } from './inspection-contract';

const desktop = 'a'.repeat(64);
const narrow = 'b'.repeat(64);
const views = [desktop, narrow].map(hash => ({
  hash,
  widgets: [{ id: 'chart' }, { id: 'total' }],
}));
const observations = [
  { hash: desktop, widgetId: 'chart', issue: 'none', note: '' },
  { hash: desktop, widgetId: 'total', issue: 'none', note: '' },
  { hash: narrow, widgetId: 'chart', issue: 'clipping', note: 'Cut off at the edge' },
  { hash: narrow, widgetId: 'total', issue: 'none', note: '' },
];

test('requires one valid observation per widget per screenshot, including narrow coverage', () => {
  expect(inspectionObservations(views, { observations })).toEqual(observations);
  for (const response of [
    observations.slice(0, 3),
    [...observations.slice(0, 3), observations[0]],
    [...observations.slice(0, 3), { ...observations[3], hash: 'c'.repeat(64) }],
    [...observations.slice(0, 3), { ...observations[3], widgetId: 'other' }],
    [...observations.slice(0, 3), { ...observations[3], issue: 'looks-good' }],
  ]) {
    expect(() => inspectionObservations(views, { observations: response })).toThrow();
  }
});

test('requires a complete restricted receipt bound to the exact revisions and execution IDs', () => {
  const analysis = '00000000-0000-4000-8000-000000000001';
  const definitionHash = 'f'.repeat(64);
  const target = {
    boardId: '00000000-0000-4000-8000-000000000002',
    boardRevision: 7,
    analysisRevisions: { [analysis]: 2 },
    expectedWidgets: [{ id: 'chart', definitionHash }],
  };
  const widget = {
    id: 'chart',
    state: 'empty',
    definitionHash,
    executionId: '00000000-0000-4000-8000-000000000003',
  };
  const panel = (hash: string, width: number, height: number) => ({
    hash,
    viewport: { width, height },
    offset: 0,
    widgets: [widget],
  });
  const { expectedWidgets, ...bindings } = target;
  const receipt = {
    ...bindings,
    status: 'rendered_not_inspected',
    errors: [],
    completedAt: '2026-10-12T03:00:00.000Z',
    views: [panel(desktop, 1440, 1000), panel(narrow, 390, 844)],
  };
  expect(inspectionReceipt(target, receipt)).toEqual(receipt);
  for (const invalid of [
    { ...receipt, boardRevision: 8 },
    { ...receipt, analysisRevisions: { [analysis]: 3 } },
    { ...receipt, errors: ['browser_error'] },
    { ...receipt, views: [receipt.views[0]] },
    {
      ...receipt,
      views: [
        receipt.views[0],
        { ...receipt.views[1], widgets: [{ ...widget, executionId: analysis }] },
      ],
    },
  ])
    expect(() => inspectionReceipt({ ...bindings, expectedWidgets }, invalid)).toThrow();
});
