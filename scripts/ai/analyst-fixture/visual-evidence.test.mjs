import assert from 'node:assert/strict';
import test from 'node:test';
import { completeDockerFreeEvidence } from './visual-evidence.mjs';

function settled() {
  const widgets = Array.from({ length: 12 }, (_, i) => ({ id: `w${i + 1}` }));
  const views = [
    { viewport: { width: 1440, height: 1000 }, offset: 0, hash: 'a'.repeat(64), widgets },
    { viewport: { width: 390, height: 844 }, offset: 0, hash: 'b'.repeat(64), widgets },
    { viewport: { width: 390, height: 844 }, offset: 764, hash: 'c'.repeat(64), widgets },
  ];
  return {
    receipt: { boardRevision: 1, status: 'rendered_not_inspected', views },
    observations: views.flatMap(view =>
      widgets.map(({ id }) => ({ widgetId: id, hash: view.hash, issue: 'none' })),
    ),
    dispatched: true,
    attempts: 1,
    pixelsCleared: true,
    rawReceiptCleared: true,
  };
}

test('the fixture accepts all 36 settled observations for three exact full-board panels', () => {
  assert.equal(completeDockerFreeEvidence(JSON.stringify(settled())), true);
});

test('the fixture rejects count-preserving gaps, retained pixels and incomplete settlement', () => {
  for (const change of [
    data => {
      data.observations[35] = data.observations[0];
    },
    data => {
      data.receipt.views[1].offset = 1;
    },
    data => {
      data.receipt.views[0].widgets[0].id = 'other';
    },
    data => {
      data.pixelsCleared = false;
    },
    data => {
      data.rawReceiptCleared = false;
    },
    data => {
      data.dispatched = false;
    },
    data => {
      data.attempts = 2;
    },
  ]) {
    const data = settled();
    change(data);
    assert.equal(completeDockerFreeEvidence(JSON.stringify(data)), false);
  }
  assert.equal(completeDockerFreeEvidence('invalid JSON'), false);
});
