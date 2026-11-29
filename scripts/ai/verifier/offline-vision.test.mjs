import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { inspectOffline } from '../../../src/lib/ai/assistant/analyst/render-queue/offline-vision.mjs';

function panel(width, offset, shade, widgets = 12) {
  function chunk(type, data) {
    const body = Buffer.concat([Buffer.from(type), data]);
    const frame = Buffer.alloc(8);
    frame.writeUInt32BE(data.length);
    frame.writeUInt32BE(crc32(body), 4);
    return Buffer.concat([frame.subarray(0, 4), body, frame.subarray(4)]);
  }
  const bytes = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010802000000', 'hex')),
    chunk('IDAT', deflateSync(Buffer.of(0, shade, 0, 0))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  return {
    view: {
      viewport: { width, height: width === 1440 ? 1000 : 844 },
      offset,
      hash: createHash('sha256').update(bytes).digest('hex'),
      widgets: Array.from({ length: widgets }, (_, i) => ({ id: `w${i + 1}` })),
    },
    image: { mime: 'image/png', bytes },
  };
}
const signal = new AbortController().signal;

test('the controlled 12-widget profile returns one observation per exact widget on every PNG', () => {
  const panels = [panel(1440, 0, 1), panel(390, 0, 2), panel(390, 764, 3)];
  const { observations } = inspectOffline(panels, signal, '12-widget');
  assert.equal(observations.length, 36);
  for (const { view } of panels) {
    const covered = observations.filter(row => row.hash === view.hash);
    assert.deepEqual(
      covered.map(row => row.widgetId),
      ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9', 'w10', 'w11', 'w12'],
    );
    assert.ok(covered.every(row => row.issue === 'none'));
  }
});

test('the explicit full-board profile rejects partial, duplicate, and mismatched inputs', () => {
  const desktop = panel(1440, 0, 1);
  const narrow = panel(390, 0, 2);
  const duplicate = panel(390, 0, 3);
  duplicate.view.widgets[11].id = 'w1';
  const wrongImage = { ...narrow, image: desktop.image };
  for (const panels of [
    [desktop],
    [desktop, panel(390, 0, 3, 11)],
    [desktop, duplicate],
    [desktop, wrongImage],
    [desktop, narrow, narrow],
    [desktop, panel(390, 764, 3)],
    [panel(1440, 0, 4, 1), panel(390, 0, 5, 1)],
  ])
    assert.throws(
      () => inspectOffline(panels, signal, '12-widget'),
      /unexpected_offline_vision_input/,
    );
});

test('the legacy controlled profile still requires exactly the two single-card views', () => {
  assert.equal(
    inspectOffline([panel(1440, 0, 1, 1), panel(390, 0, 2, 1)], signal).observations.length,
    2,
  );
  assert.throws(
    () => inspectOffline([panel(1440, 0, 1), panel(390, 0, 2)], signal),
    /unexpected_offline_vision_input/,
  );
});
