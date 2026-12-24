import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, splashGone } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * XSLT is not used by Tars, it is off in every window it opens (electron/core/window-manager.ts and
 * electron/core/tray-panel-manager.ts). Electron hands webPreferences.disableBlinkFeatures to the renderer
 * process, and a name Chromium does not know is ignored without an error: this spec proves the name is right.
 *
 * A harmless SVG image with an embedded XSLT sheet that would paint it red instead of green is put in the real
 * app's page by the test itself, both as a data: URL and as an attached file read through /api/local-file. An
 * ordinary SVG image is the control: it must still show. With XSLT off the sheet has no effect (the image stays
 * green), the window is still alive after both images, and no page error is thrown. Red on a build without the
 * setting: the sheet runs and paints the image red.
 *
 * The artefact: values.json (each image's size and centre pixel, whether the window answered) and one screenshot
 * per image in the test's output folder.
 */

const SIZE = 48;
const BLUE = '#0000FF';
const GREEN = '#00A000';

function svg(body: string, sheet = ''): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${sheet}<svg xmlns="http://www.w3.org/2000/svg" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">${body}</svg>`;
}

const ORDINARY_SVG = svg(`<rect width="${SIZE}" height="${SIZE}" fill="${BLUE}"/>`);

const TRANSFORMED_SVG = svg(
  `<xsl:stylesheet id="sheet" version="1.0"><xsl:template match="/"><svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}"><rect width="${SIZE}" height="${SIZE}" fill="#E00000"/></svg></xsl:template></xsl:stylesheet><rect width="${SIZE}" height="${SIZE}" fill="${GREEN}"/>`,
  '<?xml-stylesheet type="text/xsl" href="#sheet"?>\n',
);

type Rgb = { r: number; g: number; b: number };
const rgb = (hex: string): Rgb | null => {
  const match = /^#([0-9A-F]{2})([0-9A-F]{2})([0-9A-F]{2})$/.exec(hex);
  return match ? { r: parseInt(match[1], 16), g: parseInt(match[2], 16), b: parseInt(match[3], 16) } : null;
};
const isBlue = (hex: string) => { const c = rgb(hex); return c !== null && c.b > 200 && c.r < 40 && c.g < 40; };
const isGreen = (hex: string) => { const c = rgb(hex); return c !== null && c.g > 120 && c.r < 40 && c.b < 40; };

test('a window turns on only what Tars uses: an embedded sheet has no effect and the window stays alive', async () => {
  test.setTimeout(180_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-blink-')));
  const attachments = path.join(home, '.tars', 'vault', 'attachments');
  fs.mkdirSync(attachments, { recursive: true });
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const attached = path.join(attachments, 'probe.svg');
  fs.writeFileSync(attached, TRANSFORMED_SVG);
  const port = apiPort(31884);
  const api = `http://127.0.0.1:${port}`;
  const data = (text: string) => `data:image/svg+xml;base64,${Buffer.from(text, 'utf8').toString('base64')}`;
  const sources = {
    ordinary: data(ORDINARY_SVG),
    data: data(TRANSFORMED_SVG),
    file: `${api}/api/local-file?path=${encodeURIComponent(attached)}`,
  };
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('crash', () => errors.push('page crashed'));
    await app.evaluate(({ app: running }) => {
      (globalThis as unknown as { __renderersGone: string[] }).__renderersGone = [];
      running.on('render-process-gone', (_event, _contents, details) => {
        (globalThis as unknown as { __renderersGone: string[] }).__renderersGone.push(details.reason);
      });
    });
    await splashGone(page);

    await page.evaluate((images) => {
      const probe = document.createElement('div');
      probe.id = 'svg-probe';
      probe.style.cssText = 'position:fixed;left:8px;top:8px;z-index:99999;display:flex;gap:8px;background:#fff;padding:4px;';
      for (const [name, src] of Object.entries(images)) {
        const img = document.createElement('img');
        img.id = `svg-${name}`;
        img.alt = name;
        img.width = 48;
        img.height = 48;
        img.style.display = 'block';
        img.src = src;
        probe.appendChild(img);
      }
      document.body.appendChild(probe);
    }, sources);

    await expect.poll(() => page.evaluate(() => Object.fromEntries(['ordinary', 'data', 'file'].map((name) => {
      const img = document.getElementById(`svg-${name}`) as HTMLImageElement | null;
      return [name, img ? { complete: img.complete, width: img.naturalWidth, height: img.naturalHeight } : null];
    }))), { timeout: 15_000 }).toEqual({
      ordinary: { complete: true, width: SIZE, height: SIZE },
      data: { complete: true, width: SIZE, height: SIZE },
      file: { complete: true, width: SIZE, height: SIZE },
    });
    const sizes = await page.evaluate(() => Object.fromEntries(['ordinary', 'data', 'file'].map((name) => {
      const img = document.getElementById(`svg-${name}`) as HTMLImageElement;
      return [name, { width: img.naturalWidth, height: img.naturalHeight }];
    })));

    const pixels: Record<string, string> = {};
    for (const name of ['ordinary', 'data', 'file']) {
      const file = test.info().outputPath(`svg-${name}.png`);
      await page.locator(`#svg-${name}`).screenshot({ path: file });
      pixels[name] = await app.evaluate(({ nativeImage }, shot) => {
        const image = nativeImage.createFromPath(shot);
        const { width, height } = image.getSize();
        const bitmap = image.toBitmap();
        const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
        const hex = (n: number) => n.toString(16).padStart(2, '0');
        return `#${hex(bitmap[i + 2])}${hex(bitmap[i + 1])}${hex(bitmap[i])}`.toUpperCase();
      }, file);
    }

    await page.waitForTimeout(500);
    const alive = await page.evaluate(() => ({ probe: Boolean(document.getElementById('svg-probe')), ready: document.readyState }));
    const gone = await app.evaluate(() => (globalThis as unknown as { __renderersGone: string[] }).__renderersGone);
    recordValues({ pixels, sizes, alive, gone, errors });

    expect(isBlue(pixels.ordinary), `an ordinary SVG still shows (${pixels.ordinary})`).toBe(true);
    expect(isGreen(pixels.data), `the embedded sheet has no effect on a data: image (${pixels.data})`).toBe(true);
    expect(isGreen(pixels.file), `the embedded sheet has no effect on an attached file (${pixels.file})`).toBe(true);
    expect(gone, 'no renderer process went away').toEqual([]);
    expect(errors, 'no page error').toEqual([]);
    expect(page.isClosed(), 'the window is still alive').toBe(false);
    expect(alive.probe, 'the page still answers').toBe(true);
  } finally {
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});
