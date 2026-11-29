import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createBubblewrapLauncher,
  createDockerLauncher,
  isRestrictedLauncher,
  VERIFIER_ORIGIN,
} from '../../../src/lib/analyst-verifier/launcher.mjs';

test('accepts only a staged, explicit runtime path for the trusted Linux launcher', () => {
  for (const runtime of [
    undefined,
    '',
    '.',
    '.next/standalone',
    '/',
    '/tmp/missing-verifier-runtime',
  ]) {
    assert.throws(() => createBubblewrapLauncher({ runtime }), /bubblewrap_unavailable/);
  }
  assert.equal(isRestrictedLauncher({ launch() {}, origin: VERIFIER_ORIGIN }), false);
});

test('a registered Docker launcher cannot satisfy explicit Bubblewrap selection', () => {
  const docker = createDockerLauncher();
  assert.equal(isRestrictedLauncher(docker, 'docker'), true);
  assert.equal(isRestrictedLauncher(docker, 'bubblewrap'), false);
});
