import assert from 'node:assert/strict';
import test from 'node:test';
import * as launchers from '../../../src/lib/analyst-verifier/launcher.mjs';

test('Landlock is explicit, fails closed with no staged runtime and cannot reuse Docker', () => {
  assert.equal(typeof launchers.createLandlockLauncher, 'function');
  for (const path of [undefined, '', '.', '/', '/tmp/nonexistent-landlock-stage'])
    assert.throws(
      () => launchers.createLandlockLauncher({ runtime: path }),
      /landlock_unavailable/,
    );
  assert.equal(launchers.isRestrictedLauncher(launchers.createDockerLauncher(), 'landlock'), false);
});
