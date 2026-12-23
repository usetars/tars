// E2E: Settings, Integrations, Dictation (3.0.0, FRO-851): the built-in models, their size and licence, the download, its
// progress, Cancel, Remove, Repair and each refusal. Frames: "B · Settings · Integrations · Dictation" of
// design/modern-a.pen for the rows, 15.164 of design/b/settings.pen for the section's place, the last of its tab.
//
// The engine is a stand-in (dictation-stand-in.ts): no model is downloaded and nothing leaves the test. What the engine
// itself does (the request, the files, their hashes) is e2e/dictation.spec.ts's, which comes with it.
//
// How it can fail, written before the code:
// 1. A build whose engine has no dictation shows an empty section, or finds it by a link or by the search.
// 2. The section is not the last of Integrations, or a model is missing, out of the catalog's order, or without its
//    languages, its size or its licence; or who made it is nowhere.
// 3. Opening the page asks for more than the list: a download nobody clicked for.
// 4. Download shows nothing until the end; the figures or the bar do not follow the engine; the other models lose their
//    Download.
// 5. A second download refused says nothing, says it on the wrong model, stops the first, or its reason goes at the first
//    one's next step.
// 6. Cancel does not bring Download back; the answer of the download it stopped comes later and reads as a refusal.
// 7. An interrupted download does not say how far it went, or cannot be taken up again or given up.
// 8. While the files are checked something can be clicked; once installed the model still offers Download, or no Remove.
// 9. A refusal is said in other words than the engine's, or leaves no Retry.
// 10. A damaged model does not say why, or has no Repair.
// 11. Left and opened again, the page has lost where the download is; or a state that came while the list was being read
//     is lost under the older list.
// 12. The list cannot be read and the page stays empty, or loading, with no way to try again.
// 13. A model that could not be removed says nothing.
// 14. A row is cut or runs out of the page at 600, 1200, 1600 or 2560 wide.
// 15. The search does not find it by "dictation" or by a model's name, or does not lead to it.
// 16. Anything uncaught on the page.
//
// Artefact: values.json (each row as it reads in each state, the calls the engine received) and one picture per state.
// Red on 47092623b9: no section Dictation.
// Reproduce: npx playwright test e2e/dictation-settings.spec.ts
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DictationModelView } from '../src/lib/dictation';
import { dictationStandIn, engineCalls, engineSays, engineWill, release, waitingCalls } from './dictation-stand-in';
import { launchSandboxed, listenForErrors, recordValues, removeHome, seedSandbox, splashGone, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

const codes = (n: number) => Array.from({ length: n }, (_, i) => `l${i}`);
const PARAKEET = 'parakeet-tdt-0.6b-v3-int8';
const TURBO = 'whisper-large-v3-turbo-int8';
const BASE = 'whisper-base-int8';
const MODELS: DictationModelView[] = [
  { id: PARAKEET, name: 'Parakeet v3', languages: codes(25), license: 'CC-BY-4.0', attribution: 'NVIDIA Parakeet TDT 0.6B v3, CC BY 4.0', sizeBytes: 670_576_784, state: { kind: 'absent' } },
  { id: TURBO, name: 'Whisper large-v3-turbo', languages: codes(100), license: 'MIT', attribution: 'OpenAI Whisper large-v3-turbo, MIT', sizeBytes: 1_036_613_791, state: { kind: 'absent' } },
  { id: BASE, name: 'Whisper base', languages: codes(99), license: 'MIT', attribution: 'OpenAI Whisper base, MIT', sizeBytes: 160_609_290, state: { kind: 'absent' } },
];

const section = (page: Page) => page.locator('#settings-block-dictation');
const model = (page: Page, id: string) => page.locator(`[data-dictation-model="${id}"]`);

/** A model's row as it reads. */
const reads = (page: Page, id: string) => model(page, id).evaluate(row => ({
  name: row.querySelector('[data-settings-label]')?.textContent ?? '',
  facts: row.querySelector('[data-model-facts]')?.textContent ?? '',
  progress: row.querySelector('[data-model-progress]')?.textContent ?? '',
  percent: row.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow') ?? '',
  state: row.querySelector('[data-model-state]')?.textContent ?? '',
  buttons: [...row.querySelectorAll('button')].map(b => b.textContent ?? ''),
  said: row.querySelector('[role="alert"]')?.textContent ?? '',
}));
const AT_REST = { progress: '', percent: '', state: '', buttons: ['Download'], said: '' };

async function open(page: Page): Promise<void> {
  await page.goto(`${DEV_URL}/settings?section=dictation`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
}

test('dictation in Settings: the models, their download, and what each refusal says', async () => {
  test.setTimeout(300_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-dictation-settings-')));
  seedSandbox(home);
  const values: Record<string, unknown> = {};
  const keep = (name: string, value: unknown) => { values[name] = value; recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32064), DOROTHY_E2E: '1' } });
    const tars = app;
    const page = await tars.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1200, height: 800 });
    const row = (id: string) => expect.poll(() => reads(page, id), { timeout: 15_000 });
    const press = (id: string, name: string) => model(page, id).getByRole('button', { name }).click();

    // 1. No engine yet: the section is nowhere. Skipped the day the engine brings its own, where it is offered.
    await open(page);
    const engine = await page.evaluate(() => !!(window as unknown as { electronAPI?: { dictation?: unknown } }).electronAPI?.dictation);
    keep('engine in this build', engine);
    if (!engine) {
      await page.getByTestId('settings-nav').locator('[data-settings-page="integrations"]').click();
      await expect(page.locator('#settings-block-discord')).toBeVisible({ timeout: 60_000 });
      await expect(section(page)).toHaveCount(0);
      await page.getByLabel('Search settings').fill('dictation');
      await expect(page.locator('[data-settings-search-results]')).toHaveText('Nothing found');
    }

    await dictationStandIn(tars, home, MODELS);
    await open(page);

    // 2, 3.
    await expect(section(page).getByRole('heading', { name: 'Dictation' })).toBeVisible({ timeout: 60_000 });
    await expect(section(page).locator('[data-dictation-model]')).toHaveCount(3);
    expect(await section(page).locator('[data-dictation-model]').evaluateAll(all => all.map(r => r.getAttribute('data-dictation-model')))).toEqual([PARAKEET, TURBO, BASE]);
    expect(await page.locator('[data-settings-block]').last().getAttribute('data-settings-block')).toBe('dictation');
    await row(PARAKEET).toEqual({ ...AT_REST, name: 'Parakeet v3', facts: '25 languages · 670 MB · CC-BY-4.0' });
    await row(TURBO).toEqual({ ...AT_REST, name: 'Whisper large-v3-turbo', facts: '100 languages · 1.04 GB · MIT' });
    await row(BASE).toEqual({ ...AT_REST, name: 'Whisper base', facts: '99 languages · 160 MB · MIT' });
    await expect(model(page, PARAKEET).locator('[data-model-facts]')).toHaveAttribute('title', 'NVIDIA Parakeet TDT 0.6B v3, CC BY 4.0');
    expect(await engineCalls(tars)).toEqual([]);
    keep('nothing installed', [await reads(page, PARAKEET), await reads(page, TURBO), await reads(page, BASE)]);
    await stepShot(page, '01-nothing-installed');

    // 4.
    await press(PARAKEET, 'Download');
    await row(PARAKEET).toMatchObject({ state: 'downloading', progress: '0 of 670 MB', percent: '0', buttons: ['Cancel'] });
    await engineSays(tars, PARAKEET, { kind: 'downloading', received: 312_900_000, total: 670_576_784 });
    await row(PARAKEET).toMatchObject({ state: 'downloading', progress: '312 of 670 MB', percent: '46', buttons: ['Cancel'], facts: '25 languages · 670 MB · CC-BY-4.0' });
    await row(BASE).toMatchObject(AT_REST);
    keep('downloading', await reads(page, PARAKEET));
    await stepShot(page, '02-downloading');

    // 5.
    await press(BASE, 'Download');
    await row(BASE).toMatchObject({ ...AT_REST, said: 'Parakeet v3 is downloading. One model downloads at a time.' });
    await row(PARAKEET).toMatchObject({ state: 'downloading', said: '' });
    keep('a second download', await reads(page, BASE));
    await stepShot(page, '03-second-refused');

    // 11. Left and opened again.
    await page.getByTestId('settings-nav').locator('[data-settings-page="general"]').click();
    await expect(section(page)).toHaveCount(0);
    await page.getByTestId('settings-nav').locator('[data-settings-page="integrations"]').click();
    await row(PARAKEET).toMatchObject({ state: 'downloading', progress: '312 of 670 MB', buttons: ['Cancel'] });
    // 5, on a page that has heard nothing yet of the download that runs.
    await press(BASE, 'Download');
    await row(BASE).toMatchObject({ said: 'Parakeet v3 is downloading. One model downloads at a time.' });
    await engineSays(tars, PARAKEET, { kind: 'downloading', received: 400_000_000, total: 670_576_784 });
    await row(PARAKEET).toMatchObject({ progress: '400 of 670 MB' });
    expect(await reads(page, BASE)).toMatchObject({ said: 'Parakeet v3 is downloading. One model downloads at a time.' });

    // 6.
    await press(PARAKEET, 'Cancel');
    await row(PARAKEET).toMatchObject(AT_REST);
    await engineWill(tars, { held: [`download ${PARAKEET}`], answers: { [`download ${PARAKEET}`]: { ok: false, reason: 'The download of Parakeet v3 was stopped.' } } });
    await press(PARAKEET, 'Download');
    await engineSays(tars, PARAKEET, { kind: 'downloading', received: 1_000_000, total: 670_576_784 });
    await press(PARAKEET, 'Cancel');
    await row(PARAKEET).toMatchObject(AT_REST);
    expect(await release(tars)).toEqual([`download ${PARAKEET}`]);
    // A round trip through the window after the late answer, then the row.
    await page.evaluate(() => new Promise(done => setTimeout(done, 500)));
    expect(await reads(page, PARAKEET)).toMatchObject(AT_REST);

    // 7.
    await engineSays(tars, PARAKEET, { kind: 'paused', received: 312_900_000, total: 670_576_784 });
    await row(PARAKEET).toMatchObject({ state: 'paused at 46%', progress: '312 of 670 MB', percent: '46', buttons: ['Resume', 'Cancel'], said: '' });
    keep('paused', await reads(page, PARAKEET));
    await stepShot(page, '04-paused');
    await press(PARAKEET, 'Resume');
    await row(PARAKEET).toMatchObject({ state: 'downloading', buttons: ['Cancel'] });

    // 8.
    await engineSays(tars, PARAKEET, { kind: 'verifying' });
    await row(PARAKEET).toMatchObject({ state: 'verifying', buttons: [], progress: '' });
    await stepShot(page, '05-verifying');
    await engineSays(tars, PARAKEET, { kind: 'installed' });
    await row(PARAKEET).toMatchObject({ state: 'installed', buttons: ['Remove'], progress: '', said: '' });
    keep('installed', await reads(page, PARAKEET));
    await stepShot(page, '06-installed');

    // 13, then 8 again.
    await engineWill(tars, { answers: { [`remove ${PARAKEET}`]: { ok: false } } });
    await press(PARAKEET, 'Remove');
    await row(PARAKEET).toMatchObject({ state: 'installed', buttons: ['Remove'], said: 'Tars could not remove Parakeet v3' });
    await stepShot(page, '07-not-removed');
    await press(PARAKEET, 'Remove');
    await row(PARAKEET).toMatchObject(AT_REST);

    // 9. The contract's sentences, one by one.
    const said: Record<string, unknown> = {};
    for (const reason of [
      'Whisper large-v3-turbo needs 1.04 GB and Tars keeps 2 GB free; 2.4 GB are free.',
      "The model's host refused the download. Tars can't fetch Whisper large-v3-turbo now.",
      'The download of Whisper large-v3-turbo came out damaged and was removed. Try again.',
      'The disk filled up while downloading Whisper large-v3-turbo.',
      "Whisper large-v3-turbo is downloaded but Tars couldn't put it in place. Try again.",
      "Tars won't write models there: the models folder isn't a plain folder.",
    ]) {
      await engineSays(tars, TURBO, { kind: 'failed', reason });
      await row(TURBO).toMatchObject({ state: 'download failed', buttons: ['Retry'], said: reason, progress: '' });
      said[reason] = await reads(page, TURBO);
    }
    keep('refusals', said);
    await stepShot(page, '08-failed');
    await press(TURBO, 'Retry');
    await row(TURBO).toMatchObject({ state: 'downloading', buttons: ['Cancel'], said: '' });
    await press(TURBO, 'Cancel');
    await row(TURBO).toMatchObject(AT_REST);

    // 10.
    const why = 'Whisper base has changed on disk since it was downloaded.';
    await engineSays(tars, BASE, { kind: 'damaged', why });
    await row(BASE).toMatchObject({ state: 'damaged', buttons: ['Repair', 'Remove'], said: why });
    keep('damaged', await reads(page, BASE));
    await stepShot(page, '09-damaged');
    await press(BASE, 'Repair');
    await row(BASE).toMatchObject({ state: 'verifying', buttons: [], said: '' });

    // 14. The widest rows a state gives.
    await engineSays(tars, PARAKEET, { kind: 'paused', received: 312_900_000, total: 670_576_784 });
    await engineSays(tars, TURBO, { kind: 'failed', reason: "Whisper large-v3-turbo is downloaded but Tars couldn't put it in place. Try again." });
    await engineSays(tars, BASE, { kind: 'damaged', why });
    await row(BASE).toMatchObject({ state: 'damaged' });
    const widths: Record<string, unknown> = {};
    for (const width of [600, 1200, 1600, 2560]) {
      await page.setViewportSize({ width, height: width === 2560 ? 1440 : 1000 });
      const fits = await section(page).evaluate(block => ({
        page: document.documentElement.scrollWidth - window.innerWidth,
        out: [...block.querySelectorAll('button, [data-model-state], [data-model-facts], [data-settings-label], [role="progressbar"], [role="alert"]')]
          .filter(el => { const b = el.getBoundingClientRect(); const s = block.getBoundingClientRect(); return b.right > s.right + 1 || b.left < s.left - 1; })
          .map(el => el.textContent),
      }));
      widths[width] = fits;
      expect(fits, `at ${width}`).toEqual({ page: 0, out: [] });
      await stepShot(page, `10-every-state-${width}`);
    }
    keep('widths', widths);
    await page.setViewportSize({ width: 1200, height: 800 });

    // 11. A state said while the list is being read.
    await engineWill(tars, { held: ['catalog'] });
    await open(page);
    await expect.poll(async () => (await waitingCalls(tars)).length, { timeout: 60_000 }).toBeGreaterThan(0);
    await engineSays(tars, BASE, { kind: 'installed' });
    await page.evaluate(() => new Promise(done => setTimeout(done, 500)));
    await release(tars);
    await row(BASE).toMatchObject({ state: 'installed', buttons: ['Remove'] });

    // 12.
    await engineWill(tars, { catalogFails: true });
    await open(page);
    const alert = section(page).getByRole('alert');
    await expect(alert).toContainText('Could not read the dictation models', { timeout: 60_000 });
    await stepShot(page, '11-not-read');
    await engineWill(tars, { catalogFails: false });
    await alert.getByRole('button', { name: 'Try again' }).click();
    await row(BASE).toMatchObject({ state: 'installed' });

    // 15.
    for (const words of ['dictation', 'whisper']) {
      await page.getByTestId('settings-nav').locator('[data-settings-page="general"]').click();
      await page.getByLabel('Search settings').fill(words);
      await page.locator('[data-settings-search-results] button', { hasText: 'Dictation' }).click();
      await expect(section(page), words).toBeInViewport();
    }

    keep('calls', await engineCalls(tars));
    // 16. Electron logs a handler that throws, 12's, in main; the page holds nothing of it.
    expect(errors).toEqual([]);
  } finally {
    await app?.close();
    await removeHome(home);
  }
});
