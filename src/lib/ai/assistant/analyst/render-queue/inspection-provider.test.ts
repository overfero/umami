// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { imageConfiguration } from '@/lib/ai/image-capability.mjs';
import { configuredVisionProvider, type InspectionPanel } from './inspection-provider';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test('configured transport fails closed without current preflight and sends one bounded request without redirects', async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'inspection-preflight-'));
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  const response = { observations: [] };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    Response.json({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(response) } }],
    }),
  );
  vi.stubGlobal('fetch', fetch);
  const env = {
    AI_OFFLINE_FIXTURE: undefined,
    AI_ENABLED: 'true',
    AI_PROVIDER: 'synthetic',
    AI_MODEL: 'synthetic-model',
    AI_PROVIDER_KEY: 'fixture-no-credential',
    AI_BASE_URL: 'https://synthetic.invalid/v1',
    AI_EGRESS_ORIGINS: 'https://synthetic.invalid',
    AI_REASONING_LEVEL: 'medium',
    AI_IMAGE_PREFLIGHT_PATH: join(root, 'receipt.json'),
    AI_IMAGE_PREFLIGHT_SHA256: undefined,
  };
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  try {
    expect(await configuredVisionProvider()).toBeNull();
    const buildId = 'synthetic-build';
    mkdirSync(join(root, '.next'));
    mkdirSync(join(root, 'generated'));
    writeFileSync(join(root, '.next/BUILD_ID'), buildId);
    const policy = JSON.stringify({
      schemaVersion: 1,
      buildId,
      source: 'fixture',
      files: { fake: 'a'.repeat(64) },
    });
    writeFileSync(join(root, 'generated/analyst-image-policy.json'), policy);
    const now = Date.now();
    const receipt = JSON.stringify({
      schemaVersion: 1,
      kind: 'operator-attested-vision-preflight',
      configuration: imageConfiguration(env),
      policySha256: sha(policy),
      buildId,
      startedAt: now - 2000,
      completedAt: now - 1000,
      expiresAt: now + 60_000,
      outcome: 'passed',
      challengeSha256: 'b'.repeat(64),
      responseSha256: 'c'.repeat(64),
      evidenceSha256: 'd'.repeat(64),
    });
    writeFileSync(env.AI_IMAGE_PREFLIGHT_PATH, receipt);
    vi.stubEnv('AI_IMAGE_PREFLIGHT_SHA256', sha(receipt));
    const provider = await configuredVisionProvider();
    expect(provider).not.toBeNull();
    const signal = new AbortController().signal;
    const hash = 'e'.repeat(64);
    const panels: InspectionPanel[] = [
      {
        view: { hash, viewport: { width: 1440, height: 1000 }, offset: 0, widgets: [] },
        image: { hash, mime: 'image/png', bytes: Buffer.from('synthetic') },
      },
    ];
    expect(await provider!.inspect(panels, signal)).toEqual(response);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(String(url)).toBe('https://synthetic.invalid/v1/chat/completions');
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store', signal });
    expect(options?.body).toEqual(expect.stringContaining('data:image/png;base64,c3ludGhldGlj'));
    fetch.mockResolvedValueOnce(new Response('x'.repeat(128 * 1024 + 1)));
    await expect(provider!.inspect(panels, signal)).rejects.toThrow('vision_response_budget');
    vi.stubEnv('AI_IMAGE_PREFLIGHT_SHA256', undefined);
    expect(await provider!.allowed()).toBe(false);
    await expect(provider!.inspect(panels, signal)).rejects.toThrow('vision_preflight_unavailable');
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  }
});
