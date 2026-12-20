import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Share traces, one switch (the owner's decision of 17/12: "juste 1 bouton pour autoriser les traces", training said in
 * the terms), in the real app, against a back-office stand-in on loopback. Frames: `Traces · upload`, its light copy,
 * and `Traces · upload · share traces off`.
 *
 * Since the owner's series 2 of 18 December (#956, #966) the switch is « Share recordings », in Settings, General,
 * Session recording (frames c5 5.16 and 5.17): its value says Off in 2.1.0's words, or `on · <the uploader's state>`;
 * the line under it says what leaves, the share sentence, in sight whether on or off; turning it on asks first, the same
 * sentence under the question, and Share gives the consent.
 *
 * Written before the code. How it can fail:
 * 1. the words are not the owner's of 17/12, word for word, off and on;
 * 2. a second switch, for training, is drawn;
 * 3. training does not follow the one consent: on with sharing, off with it (main's own value, readTraining);
 * 4. an install that shared before 2.1.0 does not keep its switch on, training with it.
 *
 * The artefact: a screenshot per step, values.json with the switch as the window shows it, its words, and main's
 * training value. Reproduce: `npx playwright test e2e/traces-share-and-training.spec.ts --retries=0`.
 */

const S_OFF = 'Off. Nothing about your sessions leaves this computer.';
/** The share line names the address set; the back-office here is never Tars's traces server (the Audit's L1 on #931). */
const S_ON = (url: string) => `The full sessions recorded on this computer go to the traces server at ${url}: every request and answer, and the code and files the agents read, with secrets masked first. Sessions recorded before you turned this on go too. People and AI agents at Tars may read and replay them to measure and improve agents, and they are also used to train models. Each model server is told the agent, session and install of every request. Turning this off stops sending; Delete everything sent, below, erases what the server holds.`;
const dist = path.resolve('electron', 'dist');

const AGENT = 'eeee5555-0000-4000-8000-0000000000f7';
const GIB = 1024 ** 3;

/** A back-office stand-in: installs, batches, blobs, and the install's training value (#678's contract). */
async function backOffice() {
  const calls: Array<{ method?: string; url?: string; body: string; at: string }> = [];
  let installs = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = req.url ?? '';
      // A batch's body is gzip and long: its size only.
      calls.push({ method: req.method, url, body: url.startsWith('/v1/batches/') || url.startsWith('/v1/blobs/') ? `${body.length} bytes` : body, at: new Date().toISOString() });
      const answer = (status: number, out: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out)); };
      if (req.method === 'POST' && url === '/v1/installs') { installs++; answer(201, { installId: `inst-${installs}`, token: `tbi_${installs}` }); return; }
      if (req.method === 'PUT' && url === '/v1/installs/me/consent') {
        let training: unknown = null;
        try { training = (JSON.parse(body) as { training?: unknown }).training; } catch { /* logged as it came */ }
        answer(200, { training, at: Date.now() });
        return;
      }
      if (req.method === 'POST' && url === '/v1/blobs/missing') answer(200, { missing: [] });
      else if (req.method === 'PUT' && url.startsWith('/v1/batches/')) answer(200, { missingBlobs: [] });
      else if (req.method === 'PUT' && url.startsWith('/v1/blobs/')) answer(201, { stored: true });
      else answer(404, { error: 'not_found' });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    calls,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

function sandbox(prefix: string, office: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-${prefix}-`));
  const dataDir = path.join(home, '.tars');
  const a = path.join(home, 'projects', 'project-a');
  for (const d of [a, dataDir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', a]);
  fs.writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify([{
    id: AGENT, name: 'T', character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: a, skills: [],
    provider: 'qwen-code', traces: true, createdAt: '2026-11-25T08:00:00.000Z', lastActivity: '2026-11-25T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify([a]));
  const traces = { record: true, projects: [a], capBytes: GIB, retentionDays: 30, pairs: [{ harness: 'qwen-code', models: '*' }], uploadUrl: office };
  return { home, a, dataDir, privateDir: path.join(home, '.tars-private'), traces };
}

const launch = (home: string, port: string) => launchSandboxed(electron, home, {
  env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
});
async function openUpload(app: ElectronApplication, errors: string[]): Promise<Page> {
  const page = await app.firstWindow();
  listenForErrors(page, errors);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${DEV_URL}/settings?section=session-recording`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('switch', { name: 'Record sessions', exact: true }), 'the block has read its settings').toBeEnabled({ timeout: 60_000 });
  await expect(page.locator('[data-share-value]'), 'the block has read the uploader').not.toHaveText('reading', { timeout: 60_000 });
  return page;
}
const share = (page: Page) => page.getByRole('switch', { name: 'Share recordings', exact: true });
/** The switch's value: Off in 2.1.0's words, or `on · <state>`. */
const words = (page: Page) => page.locator('[data-share-value]');
/** What leaves, said under the switch whether it is on or off. */
const what = (page: Page) => page.locator('[data-share-what]');
/** On, after its question: the same sentence under it, then Share. */
async function turnOn(page: Page, url: string) {
  await share(page).click();
  const ask = page.getByRole('dialog').filter({ hasText: 'Share your recordings?' });
  await expect(ask).toContainText(S_ON(url), { timeout: 15_000 });
  await ask.getByRole('button', { name: 'Share', exact: true }).click();
}
/** Training as main holds it: it follows the one consent. */
const trainingOf = (app: ElectronApplication) => app.evaluate((_e, d) => process.mainModule!.require(`${d}/services/traces-runtime.js`).readTraining().value, dist) as Promise<boolean>;

/** The switch as the window shows it, its words, the switches drawn, and main's training value. */
async function read(app: ElectronApplication, page: Page) {
  return {
    share: await share(page).getAttribute('aria-checked'),
    words: (await words(page).innerText()).trim(),
    what: (await what(page).innerText()).trim(),
    trainingSwitches: await page.getByRole('switch', { name: /train/i }).count(),
    training: await trainingOf(app),
  };
}

test('share traces is one switch: the owner\'s words off and on, and training follows it in main', async () => {
  test.setTimeout(4 * 60_000);
  const office = await backOffice();
  const s = sandbox('share-one-switch', office.url);
  fs.writeFileSync(path.join(s.dataDir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, traces: s.traces }, null, 2));
  const errors: string[] = [];
  const seen: Record<string, unknown> = { office: office.url };
  const app = await launch(s.home, apiPort(31398));
  try {
    const page = await openUpload(app, errors);

    // A new install: off, in the owner's words, one switch.
    await expect(share(page)).toHaveAttribute('aria-checked', 'false');
    seen.fresh = await read(app, page);
    expect(seen.fresh).toMatchObject({ share: 'false', words: S_OFF, what: S_ON(office.url), trainingSwitches: 0 });
    await stepShot(page, '01-off');

    // On, after its question: its words, and training with it.
    await turnOn(page, office.url);
    await expect(share(page)).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    await expect(words(page)).toHaveText(/^on · /, { timeout: 15_000 });
    await expect(what(page)).toHaveText(S_ON(office.url));
    seen.on = await read(app, page);
    expect(seen.on).toMatchObject({ share: 'true', what: S_ON(office.url), trainingSwitches: 0, training: true });
    await stepShot(page, '02-on');

    // Off: its words, and training withdrawn with it.
    await share(page).click();
    await expect(share(page)).toHaveAttribute('aria-checked', 'false', { timeout: 15_000 });
    await expect(words(page)).toHaveText(S_OFF);
    seen.off = await read(app, page);
    expect(seen.off).toEqual({ share: 'false', words: S_OFF, what: S_ON(office.url), trainingSwitches: 0, training: false });

    seen.calls = office.calls;
    recordValues({ seen, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await office.close();
    await removeHome(s.home);
  }
});

// Since the two switches (the orchestrator's decision of 18/12, after the Audit's B1 on #956), a consent given before
// them is taken back once at the first start: it covered the agents and projects opted in, less than every session
// recorded. Until then this test showed the switch kept on.
test('an install that shared before the two switches finds its switch off once, and turns it on again knowingly', async () => {
  test.setTimeout(3 * 60_000);
  const office = await backOffice();
  const s = sandbox('share-one-switch-before', office.url);
  // What 2.0.6 left: the consent in the settings and confirmed in the private folder, training on with it.
  const at = '2026-12-01T10:00:00.000Z';
  fs.writeFileSync(path.join(s.dataDir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, traces: { ...s.traces, uploadConsentAt: at } }, null, 2));
  fs.mkdirSync(s.privateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(s.privateDir, 'traces-upload-consent'), at, { mode: 0o600 });
  fs.writeFileSync(path.join(s.privateDir, 'traces-training.json'), `${JSON.stringify({ training: true, owed: false, at })}\n`, { mode: 0o600 });
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const app = await launch(s.home, apiPort(31399));
  try {
    const page = await openUpload(app, errors);
    await expect(share(page)).toHaveAttribute('aria-checked', 'false', { timeout: 30_000 });
    seen.asked = JSON.parse(fs.readFileSync(path.join(s.privateDir, 'traces-two-switches-asked.json'), 'utf8'));
    seen.consentFile = fs.existsSync(path.join(s.privateDir, 'traces-upload-consent')) ? fs.readFileSync(path.join(s.privateDir, 'traces-upload-consent'), 'utf8') : null;
    expect(seen.asked, 'the ask, recorded once').toMatchObject({ sharingTurnedOff: true });
    expect(seen.consentFile ?? '', 'the old consent off the disk').toBe('');
    await stepShot(page, '05-shared-before-two-switches');

    // Turned on again by the owner: it stays on through a restart, the ask not run twice.
    await turnOn(page, office.url);
    await expect(share(page)).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });
    await app.close();
    const again = await launch(s.home, apiPort(31399));
    try {
      const page2 = await openUpload(again, errors);
      await expect(share(page2), 'the new yes after a restart').toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });
      await stepShot(page2, '06-on-again-after-restart');
    } finally {
      await again.close().catch(() => { /* gone */ });
    }

    recordValues({ seen, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await office.close();
    await removeHome(s.home);
  }
});
