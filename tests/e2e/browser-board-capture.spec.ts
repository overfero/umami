import { expect, test } from '@playwright/test';
import { createRequire } from 'node:module';

// Run against the built chat UI. The two canvas documents and capture API are synthetic;
// what runs here is the actual browser bundling/capture and draw path, not the live model.
test('captures independent widths and preserves drawn canvas pixels', async ({ page }) => {
  const require = createRequire(import.meta.url);
  const bundle = require.resolve('html-to-image/dist/html-to-image.js');
  await page.route('**/browser-capture-fixture', route =>
    route.fulfill({
      contentType: 'text/html',
      body: `<iframe style="border:0;width:1440px;height:1000px" src="/board-fixture"></iframe><iframe style="border:0;width:390px;height:844px" src="/board-fixture"></iframe>`,
    }),
  );
  await page.route('**/board-fixture', route =>
    route.fulfill({
      contentType: 'text/html',
      body: `<style>body{margin:0}html{overflow:hidden}main{height:300px;background:#f00000}@media(max-width:500px){main{height:910px;background:#0000f0}}</style><main><canvas width="80" height="80"></canvas></main><script>const c=document.querySelector('canvas').getContext('2d');c.fillStyle='#00ff00';c.fillRect(0,0,80,80);</script>`,
    }),
  );
  await page.goto('/browser-capture-fixture');
  await page.addScriptTag({ path: bundle });
  const colors = await page.evaluate(async () => {
    const toCanvas = (window as unknown as { htmlToImage: typeof import('html-to-image') })
      .htmlToImage.toCanvas;
    return Promise.all(
      [...document.querySelectorAll('iframe')].map(async frame => {
        const node = frame.contentDocument!.querySelector('main')!;
        const raster = await toCanvas(node, { pixelRatio: 1, skipAutoScale: true });
        const context = raster.getContext('2d')!;
        return {
          width: raster.width,
          height: raster.height,
          drawn: [...context.getImageData(10, 10, 1, 1).data],
          background: [...context.getImageData(90, 20, 1, 1).data],
        };
      }),
    );
  });
  expect(colors).toEqual([
    { width: 1440, height: 300, drawn: [0, 255, 0, 255], background: [240, 0, 0, 255] },
    { width: 390, height: 910, drawn: [0, 255, 0, 255], background: [0, 0, 240, 255] },
  ]);
});
