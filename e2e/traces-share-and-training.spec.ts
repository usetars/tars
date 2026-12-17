import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Share traces and Allow training on shared traces: two switches (the owner's words of 17/12, task t-7360d4ed), in
 * the real app, against a back-office stand-in on loopback that logs every call. Frames: `Traces · upload`, its light
 * copy, and `Traces · upload · share and training: each state`.
 *
 * Written before the code. How it can fail:
 * 1. the window has one switch, or training is not its own: turning sharing on turns training on with it, or a new
 *    install starts with training allowed;
 * 2. training can be turned on while sharing is off (its switch not greyed, "Needs Share traces." not said);
 * 3. turning sharing off leaves training on, or turning sharing on again brings training back without a new yes;
 * 4. the back-office is not told: no `PUT /v1/installs/me/consent` with `{ training: true }` when training is turned
 *    on, nor `{ training: false }` when it goes off with sharing;
 * 5. an install that shared before 2.1.0 (its consent standing, training on as the one switch gave it) starts with
 *    training allowed rather than off;
 * 6. the words are not the owner's, word for word, in any of the five states.
 *
 * The artefact: a screenshot per step, values.json with each switch as the window shows it, the words read, and the
 * back-office's log. Reproduce: `npx playwright test e2e/traces-share-and-training.spec.ts --retries=0`.
 */

const S_OFF = 'Off. Nothing about your sessions leaves this computer.';
const S_ON = 'On. The full sessions of the agents and projects you opt in go to Tars\'s traces server (traces.tars.cloud): every request and answer, and the code and files the agents read, with secrets masked first. Sessions recorded before you turned this on go too. People at Tars may read and replay them to measure and improve agents. Each endpoint is told the agent, session and install of every request. Turning this off stops sending; Delete everything sent, below, erases what the server holds.';
const T_NEEDS = 'Needs Share traces.';
const T_OFF = 'Off. What you share is never used to train models.';
const T_ON = 'On. Sessions you share may be used to train models. Text written by a closed model is never used. Turning this off withdraws it, for the sessions already sent too. A model already trained on them keeps what it learned.';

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
    /** The training values the back-office was told, in order. */
    trainingPuts: () => calls.filter(c => c.method === 'PUT' && c.url === '/v1/installs/me/consent').map(c => { try { return (JSON.parse(c.body) as { training?: unknown }).training; } catch { return c.body; } }),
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
  const traces = { projects: [a], capBytes: GIB, retentionDays: 30, pairs: [{ harness: 'qwen-code', models: '*' }], uploadUrl: office };
  return { home, a, dataDir, privateDir: path.join(home, '.tars-private'), traces };
}

const launch = (home: string, port: string) => launchSandboxed(electron, home, {
  env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
});
async function openUpload(app: ElectronApplication, errors: string[]): Promise<Page> {
  const page = await app.firstWindow();
  listenForErrors(page, errors);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${DEV_URL}/traces?view=upload`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Back-office address'), 'the upload view has read its settings').toBeEnabled({ timeout: 60_000 });
  return page;
}
const share = (page: Page) => page.getByRole('switch', { name: 'Share traces', exact: true });
const training = (page: Page) => page.getByRole('switch', { name: 'Allow training on shared traces', exact: true });
const words = (page: Page, which: 'share' | 'training') => page.locator(`[data-${which}-words]`);

/** Each switch as the window shows it, and its words. */
async function read(page: Page) {
  return {
    share: await share(page).getAttribute('aria-checked'),
    training: await training(page).getAttribute('aria-checked'),
    trainingDisabled: await training(page).isDisabled(),
    shareWords: (await words(page, 'share').innerText()).trim(),
    trainingWords: (await words(page, 'training').innerText()).trim(),
  };
}

test('share traces and allow training are two switches: sharing on leaves training off, sharing off turns it off for good, and the back-office is told', async () => {
  test.setTimeout(4 * 60_000);
  const office = await backOffice();
  const s = sandbox('share-training', office.url);
  fs.writeFileSync(path.join(s.dataDir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, traces: s.traces }, null, 2));
  const errors: string[] = [];
  const seen: Record<string, unknown> = { office: office.url };
  const app = await launch(s.home, apiPort(31398));
  try {
    const page = await openUpload(app, errors);

    // A new install: both off, training greyed.
    await expect(share(page)).toHaveAttribute('aria-checked', 'false');
    await expect(training(page)).toBeDisabled();
    seen.fresh = await read(page);
    expect(seen.fresh).toEqual({ share: 'false', training: 'false', trainingDisabled: true, shareWords: S_OFF, trainingWords: T_NEEDS });
    await stepShot(page, '01-both-off');

    // 1. Sharing on: training stays off, and can now be turned.
    await share(page).click();
    await expect(share(page)).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    await expect(training(page)).toBeEnabled();
    seen.sharing = await read(page);
    expect(seen.sharing).toEqual({ share: 'true', training: 'false', trainingDisabled: false, shareWords: S_ON, trainingWords: T_OFF });
    await stepShot(page, '02-sharing-training-off');

    // Training on: the back-office is told yes.
    await training(page).click();
    await expect(training(page)).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    await expect(words(page, 'training')).toHaveText(T_ON);
    await expect.poll(() => office.trainingPuts().at(-1), { timeout: 60_000, message: 'the back-office told yes' }).toBe(true);
    seen.both = await read(page);
    await stepShot(page, '03-both-on');

    // 2. Sharing off: training goes off with it, greyed, and the back-office is told no.
    await share(page).click();
    await expect(share(page)).toHaveAttribute('aria-checked', 'false', { timeout: 15_000 });
    await expect(training(page)).toHaveAttribute('aria-checked', 'false');
    await expect(training(page)).toBeDisabled();
    await expect.poll(() => office.trainingPuts().at(-1), { timeout: 60_000, message: 'the back-office told no' }).toBe(false);
    seen.sharingOff = await read(page);
    expect(seen.sharingOff).toEqual({ share: 'false', training: 'false', trainingDisabled: true, shareWords: S_OFF, trainingWords: T_NEEDS });

    // Sharing on again: training does not come back without a new yes, after a reload of the window too.
    await share(page).click();
    await expect(share(page)).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(share(page)).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
    await expect(training(page)).toBeEnabled();
    seen.sharingAgain = await read(page);
    expect(seen.sharingAgain).toEqual({ share: 'true', training: 'false', trainingDisabled: false, shareWords: S_ON, trainingWords: T_OFF });
    expect(office.trainingPuts().at(-1), 'no yes was sent with sharing').toBe(false);
    await stepShot(page, '04-sharing-again-training-off');

    seen.trainingPuts = office.trainingPuts();
    seen.calls = office.calls;
    recordValues({ seen, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await office.close();
    await removeHome(s.home);
  }
});

test('an install that shared before 2.1.0, training on with its one switch, starts with sharing on and training off', async () => {
  test.setTimeout(3 * 60_000);
  const office = await backOffice();
  const s = sandbox('share-training-before', office.url);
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
    await expect(share(page)).toHaveAttribute('aria-checked', 'true', { timeout: 30_000 });
    await expect(training(page)).toBeEnabled();
    seen.before210 = await read(page);
    expect(seen.before210).toEqual({ share: 'true', training: 'false', trainingDisabled: false, shareWords: S_ON, trainingWords: T_OFF });
    await stepShot(page, '05-shared-before-2-1-0');

    // Light, as its copy of the frame draws it.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(share(page)).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
    await stepShot(page, '06-light');

    recordValues({ seen, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await office.close();
    await removeHome(s.home);
  }
});
