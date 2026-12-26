import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, roomListSettled, seedSandbox, splashGone, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A document and a message's files show PNG, JPEG, GIF and WebP pictures by their bytes, and read
 * "SVG image not shown" for an SVG, in the real app on a sandbox HOME. No CLI is started.
 *
 * How it can fail, written before the code:
 * 1. An SVG is drawn in a Vault document or in the editor's preview: in the text (base64 or not, capitals and
 *    parameters, under the PNG type), or as a file of the Vault, named .svg or .png.
 * 2. Its place says nothing, or other words.
 * 3. A PNG or a GIF is no longer drawn, a PNG file named .svg included.
 * 4. A picture of another machine is asked for.
 * 5. SVG written in the text becomes an element.
 * 6. An SVG picked for a message is drawn in its tile, named .svg or .png; a PNG is not.
 * Red without the change: 1, 2 and 6, where every SVG in the text and the .svg file have a width.
 * The artefact: values.json (each picture's address and width, the words, the requests), the screenshots.
 */

const WORDS = 'SVG image not shown';
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="orange"/></svg>';
const SVG64 = Buffer.from(SVG).toString('base64');
const PNG64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const GIF64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
// TEST-NET-3: an address nothing answers, so no request leaves the machine either way.
const ELSEWHERE = 'http://203.0.113.9/elsewhere.png';

type Drawn = { alt: string; src: string; width: number };
type VaultWindow = { electronAPI: { vault: { createDocument(p: { title: string; content: string; author: string }): Promise<{ success: boolean }> } } };

/** The document's pictures, once each has loaded or failed. */
async function pictures(page: Page): Promise<Drawn[]> {
  await expect.poll(() => page.locator('img[alt^="case "]').evaluateAll(all => all.every(el => (el as HTMLImageElement).complete)), { timeout: 15_000 }).toBe(true);
  return page.locator('img[alt^="case "]').evaluateAll(all => all.map(el => {
    const img = el as HTMLImageElement;
    return { alt: img.alt, src: img.currentSrc.slice(0, 60), width: img.naturalWidth };
  }));
}

test('a document shows its png and gif pictures, and says where an SVG stood', async () => {
  test.setTimeout(180_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-pictures-')));
  const attachments = path.join(home, '.tars', 'vault', 'attachments');
  fs.mkdirSync(attachments, { recursive: true });
  const file = (name: string, bytes: string | Buffer) => {
    const at = path.join(attachments, name);
    fs.writeFileSync(at, bytes);
    return at;
  };
  const svgs = [
    `data:image/svg+xml;base64,${SVG64}`,
    `DATA:IMAGE/SVG+XML;charset=utf-8,${encodeURIComponent(SVG)}`,
    `data:image/png;base64,${SVG64}`,
    file('drawing.svg', SVG),
    file('disguised.png', SVG),
  ];
  const shown = [
    `data:image/png;base64,${PNG64}`,
    `data:image/gif;base64,${GIF64}`,
    file('dot.png', Buffer.from(PNG64, 'base64')),
    file('dot.svg', Buffer.from(PNG64, 'base64')),
  ];
  const content = [
    ...svgs.map((address, i) => `![case svg ${i}](${address})`),
    ...shown.map((address, i) => `![case shown ${i}](${address})`),
    `![case elsewhere](${ELSEWHERE})`,
    `Written in the text: ${SVG.replace('<svg ', '<svg id="in-the-text" ')}`,
  ].join('\n\n');

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32066), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    const elsewhere: string[] = [];
    page.on('request', request => { if (request.url().includes('203.0.113.9')) elsewhere.push(request.url()); });
    await page.goto(`${DEV_URL}/vault`, { waitUntil: 'domcontentloaded' });
    await splashGone(page);
    const made = await page.evaluate(text => (window as unknown as VaultWindow).electronAPI.vault.createDocument({ title: 'A note with pictures', content: text, author: 'e2e' }), content);
    expect(made.success, 'the note made').toBe(true);
    await page.goto(`${DEV_URL}/vault`, { waitUntil: 'domcontentloaded' });
    await splashGone(page);
    await page.getByRole('button').filter({ hasText: 'A note with pictures' }).first().click();

    const check = async (place: string) => {
      await expect(page.locator('img[alt="case shown 0"]')).toBeAttached({ timeout: 15_000 });
      // A file's words come once Tars has answered for it.
      const words = page.getByText(WORDS, { exact: true });
      await expect(words, `${place}: the words, one for each SVG`).toHaveCount(svgs.length, { timeout: 15_000 });
      const drawn = await pictures(page);
      const inText = await page.locator('#in-the-text').count();
      await stepShot(page, `pictures-${place}`);
      recordValues({ [place]: { drawn, words: await words.count(), inText, elsewhere: [...elsewhere] } });
      expect.soft(drawn.filter(p => p.alt.startsWith('case svg')), `${place}: no SVG drawn`).toEqual([]);
      expect.soft(drawn.filter(p => p.alt.startsWith('case shown') && p.width > 0).length, `${place}: the others drawn`).toBe(shown.length);
      expect.soft(drawn.filter(p => p.alt === 'case elsewhere').map(p => p.width), `${place}: another machine's picture`).toEqual([0]);
      expect.soft(elsewhere, `${place}: and never asked for`).toEqual([]);
      expect.soft(inText, `${place}: SVG in the text stays text`).toBe(0);
      await expect.soft(page.getByText('id="in-the-text"', { exact: false }).first(), `${place}: and is read there`).toBeVisible();
    };
    await check('document');
    await page.getByRole('button', { name: 'edit', exact: true }).click();
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await check('preview');
  } finally {
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

test('a file picked for a message shows its picture by its bytes, and says when it is an SVG', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-picked-'));
  seedSandbox(home, { chatRooms: true });
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32072), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.waitForLoadState('domcontentloaded');
    // Someone at work in the room, or its composer takes no file.
    await app.evaluate((_electron, dist) => {
      const req = process.mainModule!.require;
      const agent = req(`${dist}/core/agent-manager.js`).agents.get('c4');
      if (agent) agent.status = 'running';
      req(`${dist}/utils/agents-tick.js`).scheduleTick();
    }, path.resolve(process.cwd(), 'electron', 'dist'));
    await page.goto(`${DEV_URL}/chat`, { waitUntil: 'domcontentloaded' });
    await roomListSettled(page, ['orion']);
    await page.getByRole('button', { name: 'orion', exact: false }).filter({ hasText: 'orion' }).first().click();
    await expect(page.getByRole('textbox', { name: 'Message' })).toBeEditable({ timeout: 20_000 });

    await page.locator('input[type="file"]').first().setInputFiles([
      { name: 'drawing.svg', mimeType: 'image/svg+xml', buffer: Buffer.from(SVG) },
      { name: 'disguised.png', mimeType: 'image/png', buffer: Buffer.from(SVG) },
      { name: 'dot.png', mimeType: 'image/png', buffer: Buffer.from(PNG64, 'base64') },
    ]);
    for (const name of ['drawing.svg', 'disguised.png', 'dot.png']) {
      await expect(page.getByRole('button', { name: `Remove ${name}`, exact: true })).toBeAttached({ timeout: 20_000 });
    }
    const dot = page.locator('img[alt="dot.png"]');
    await expect.poll(() => dot.evaluate(el => (el as HTMLImageElement).naturalWidth), { timeout: 10_000 }).toBeGreaterThan(0);
    const svgPictures = await page.locator('img[alt="drawing.svg"], img[alt="disguised.png"]').count();
    const words = await page.getByText(WORDS, { exact: true }).count();
    await stepShot(page, 'picked-files');
    recordValues({ picked: { svgPictures, words } });
    expect.soft(svgPictures, 'no SVG in a tile').toBe(0);
    expect.soft(words, 'the words in both tiles').toBe(2);
  } finally {
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});
