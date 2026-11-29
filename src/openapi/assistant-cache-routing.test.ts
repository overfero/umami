import { unstable_getResponseFromNextConfig } from 'next/experimental/testing/server';
import { afterEach, expect, test, vi } from 'vitest';

const chat = '/ai/assistant/chats/00000000-0000-4000-8000-000000000001';

afterEach(() => {
  vi.unstubAllEnvs();
});

async function cachePolicy(path: string, basePath = '') {
  const { default: nextConfig } = await import('../../next.config');
  const response = await unstable_getResponseFromNextConfig({
    url: `https://example.com${basePath}${path}`,
    // Only run header rules here; the browser fixture exercises actual route dispatch.
    nextConfig: { headers: nextConfig.headers, basePath },
  });
  return response.headers.get('cache-control');
}

test.each(['', '/umami'])(
  'preserves private no-store on the chat and poll routes (base path %j)',
  async basePath => {
    expect(await cachePolicy(`/api${chat}`, basePath)).toBe('private, no-store');
    expect(await cachePolicy(`/api${chat}/visual-jobs`, basePath)).toBe('private, no-store');
    expect(await cachePolicy(`/api${chat}/turn`, basePath)).toBe('no-cache');
    expect(await cachePolicy('/api/ai/assistant/chats', basePath)).toBe('no-cache');
  },
);

test('a local API rewrite also keeps chat history and polling private', async () => {
  vi.resetModules();
  vi.stubEnv('API_URL', '/internal-api');
  expect(await cachePolicy(`/internal-api${chat}`, '/umami')).toBe('private, no-store');
  expect(await cachePolicy(`/internal-api${chat}/visual-jobs`, '/umami')).toBe('private, no-store');
  expect(await cachePolicy(`/internal-api${chat}/turn`, '/umami')).toBe('no-cache');
});
