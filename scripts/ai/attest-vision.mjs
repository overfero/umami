// Operator-only: packages independently reviewed live evidence; makes no provider calls.
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { imageConfiguration, resolveImageCapability } from '../../src/lib/ai/image-capability.mjs';
import { policySources } from './package-image-policy.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const checksum = value => /^[a-f0-9]{64}$/.test(value ?? '');
const [approval, evidencePath, output] = process.argv.slice(2);
try {
  if (
    approval !== '--reviewed-live-evidence' ||
    process.argv.length !== 5 ||
    !isAbsolute(output) ||
    resolve(output) !== output ||
    realpathSync(resolve(output, '..')) !== resolve(output, '..')
  )
    throw new Error('invalid_arguments');
  const policyBytes = readFileSync('generated/analyst-image-policy.json');
  const policy = JSON.parse(policyBytes);
  const buildId = readFileSync('.next/BUILD_ID', 'utf8').trim();
  const policySha256 = sha(policyBytes);
  if (
    !/^https:\/\/github\.com\/overfero\/umami\/tree\/[a-f0-9]{40}$/.test(
      process.env.NEXT_PUBLIC_SOURCE_URL ?? '',
    ) ||
    policy.schemaVersion !== 1 ||
    policy.buildId !== buildId ||
    policy.source !== process.env.NEXT_PUBLIC_SOURCE_URL ||
    !isDeepStrictEqual(
      policy.files,
      Object.fromEntries(policySources.map(file => [file, sha(readFileSync(file))])),
    )
  )
    throw new Error('build_policy_mismatch');
  const evidenceBytes = readFileSync(evidencePath);
  if (evidenceBytes.length > 128 * 1024) throw new Error('evidence_too_large');
  const evidence = JSON.parse(evidenceBytes);
  const configuration = imageConfiguration(process.env);
  const now = Date.now();
  const { startedAt, completedAt, challengeSha256, responseSha256 } = evidence;
  const expiresAt = startedAt + 24 * 60 * 60 * 1000;
  if (
    process.env.AI_OFFLINE_FIXTURE !== undefined ||
    evidence.schemaVersion !== 1 ||
    evidence.kind !== 'reviewed-live-background-vision' ||
    evidence.outcome !== 'passed' ||
    evidence.buildId !== buildId ||
    evidence.policySha256 !== policySha256 ||
    !isDeepStrictEqual(evidence.configuration, configuration) ||
    ![challengeSha256, responseSha256].every(checksum) ||
    ![startedAt, completedAt].every(Number.isSafeInteger) ||
    startedAt > completedAt ||
    completedAt > now ||
    expiresAt <= now
  )
    throw new Error('evidence_mismatch_or_expired');
  const bytes =
    JSON.stringify({
      schemaVersion: 1,
      kind: 'operator-attested-vision-preflight',
      configuration,
      policySha256,
      buildId,
      startedAt,
      completedAt,
      expiresAt,
      outcome: 'passed',
      challengeSha256,
      responseSha256,
      evidenceSha256: sha(evidenceBytes),
    }) + '\n';
  const digest = sha(bytes);
  writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
  if (
    !resolveImageCapability({
      ...process.env,
      AI_IMAGE_PREFLIGHT_PATH: output,
      AI_IMAGE_PREFLIGHT_SHA256: digest,
    }).available
  )
    throw new Error('receipt_rejected');
  console.log(`AI_IMAGE_PREFLIGHT_PATH=${output}\nAI_IMAGE_PREFLIGHT_SHA256=${digest}`);
} catch (error) {
  const code = /^[a-z_]+$/.test(error.message) ? error.message : 'invalid_input_or_io_error';
  console.error(`Vision attestation failed: ${code}`);
  process.exitCode = 1;
}
