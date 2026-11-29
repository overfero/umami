import { namespacePreflight } from '../../../src/lib/analyst-verifier/bubblewrap.mjs';

try {
  const result = namespacePreflight();
  if (result.status !== 0) {
    if (result.stderr) process.stderr.write(result.stderr);
    throw new Error();
  }
  console.log('Bubblewrap namespace preflight passed (no cgroup, Chromium, or app validation).');
} catch {
  console.error('Bubblewrap namespace preflight failed: unsupported host/session; no fallback.');
  process.exitCode = 1;
}
