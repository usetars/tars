import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { answerForTheEngine, cronJob, standInConnection, startStandInHermes } from './stand-in-hermes.mjs';

/**
 * The Schedules page, in the real app, against a stand-in of Hermes (frames 10.01 to 10.31 of design/b/schedules.pen).
 *
 * 1. The states: reading (10.02); the rows, each with when it runs in words, its next run, its last one, its failure
 *    (10.01, 10.21) and one that runs now (10.06); Hermes that stops answering, the rows kept and greyed, then back by
 *    Retry (10.05); signed out (10.04); no schedule yet (10.08); no Hermes set up, asked nothing (10.03).
 * 2. What a row does: Run now, Pause and Resume from its menu (10.07, 10.19), its past runs with the failed ones apart
 *    (10.13), Duplicate, and Delete, asked for first (10.12). Each is read back in what the stand-in received.
 * 3. A schedule's hour: created by the three choices (10.11), refused under a minute (10.10), and edited. One the three
 *    choices cannot say, the 1st of the month, keeps its hour when its name alone changes (10.30): the request Hermes
 *    gets holds the name and nothing else. Given to lists Hermes's profiles, and no empty group (10.28).
 *
 * Red on the page before this one: it has no such words, menu, dialog nor panel. Red on each mutant of the plan that
 * comes with it. For the calls a build does not answer yet, the spec answers from the same stand-in and says which in
 * values.json (`answeredByTheSpec`): empty there, everything went through the engine.
 *
 * The artefact: values.json (every sentence read, every request received) and a picture of each state.
 */

const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** Today at that hour, for the rows whose words name a clock. */
const today = (hour: number, minute: number) => new Date(new Date().setHours(hour, minute, 0, 0)).getTime();

function seedJobs() {
  const now = Date.now();
  return [
    cronJob({ id: 'audit', name: 'Nightly dependency audit', schedule: '0 3 * * *', profile: 'ops', prompt: 'Audit the lockfiles, open a task per advisory', next_run_at: iso(now + 5 * 60 * MINUTE + 11.5 * MINUTE), last_run_at: iso(today(0, 0)), last_status: 'ok', last_duration_ms: 250_000 }),
    cronJob({ id: 'triage', name: 'Kanban triage sweep', schedule: 'every 30m', profile: 'writer', prompt: 'Triage new tasks on the Docs board', next_run_at: iso(now + 11.5 * MINUTE), last_run_at: iso(today(0, 0)), last_status: 'ok', last_duration_ms: 52_000 }),
    cronJob({ id: 'notes', name: 'Weekly release notes', schedule: '0 9 * * 1', profile: 'writer', prompt: 'Draft the release notes', enabled: false, state: 'paused', paused_at: iso(now) }),
    cronJob({ id: 'backup', name: 'Backup of the gateway', schedule: '30 1 * * *', profile: 'ops', prompt: 'Back up to the NAS', next_run_at: iso(now + 90.5 * MINUTE), last_run_at: iso(today(0, 0)), last_status: 'error', last_error: 'NAS offline\n  at backup.py:12' }),
    cronJob({ id: 'invoices', name: 'Invoice export', schedule: '0 7 1 * *', profile: 'billing', prompt: 'Export the invoices of last month', next_run_at: iso(now + 9 * 24 * 60 * MINUTE) }),
    // `running_since` is Tars's own field, which its engine adds: Hermes's list does not say it.
    cronJob({ id: 'digest', name: 'Morning digest', schedule: '0 */6 * * *', profile: 'writer', prompt: 'Write the digest', running_since: iso(now - 38_000) }),
  ];
}

/** Past runs in the shape of /api/cron/jobs/<id>/runs, newest first: half an hour apart, the third failed, the fifth missed. */
function seedRuns() {
  const from = Math.floor(Date.now() / 1000) - 60;
  return Array.from({ length: 12 }, (_, i) => {
    const started_at = from - i * 1800;
    const kind = i === 2 ? 'FAILED' : i === 4 ? 'MISSED' : 'COMPLETED';
    const said = i === 2 ? 'The Docs board did not answer.' : i === 4 ? 'The gateway was asleep.' : `Triaged ${i + 1} tasks.`;
    return { id: `run${i}`, title: `${kind} · ${said}`, preview: said, started_at, ended_at: started_at + (i === 2 ? 121 : 52), is_active: false };
  });
}

const PROFILES = [
  { name: 'default', display_name: '', is_default: true, model: null },
  { name: 'ops', display_name: '', is_default: false, model: null },
  { name: 'writer', display_name: '', is_default: false, model: null },
];

function sandboxHome(connection: Record<string, unknown> | null): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-schedules-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(home, '.tars-private'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  if (connection) fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify(connection));
  return home;
}

const launch = (home: string, port: number) => launchSandboxed(electron, home, {
  env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(port), DOROTHY_E2E: '1' },
});

async function openSchedules(app: ElectronApplication, errors: string[]): Promise<Page> {
  const page = await app.firstWindow();
  listenForErrors(page, errors);
  await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`${DEV_URL}/crons`, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('heading', { name: 'Schedules', exact: true })).toBeVisible({ timeout: 90_000 });
  return page;
}

const words = async (page: Page, selector: string) => (await page.locator(selector).innerText()).replace(/\s+/g, ' ').trim();

test('Schedules: every state of Hermes, what a row does, and an hour that is never moved by mistake', async () => {
  test.setTimeout(300_000);
  const hermes = await startStandInHermes({ jobs: seedJobs(), runs: { triage: seedRuns() }, profiles: PROFILES });
  hermes.set('slow');
  const home = sandboxHome(standInConnection(hermes.port));
  const app = await launch(home, 32063);
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  const asked = (method: string, at: string) => hermes.requests.filter((r: { method: string; path: string }) => r.method === method && r.path === at);
  try {
    const page = await openSchedules(app, errors);
    const line = page.locator('[data-schedules-line]');
    const row = (id: string) => page.locator(`[data-schedule="${id}"]`);
    const dialog = page.getByRole('dialog');
    const field = (name: string) => dialog.getByRole('textbox', { name, exact: true });
    const inMenu = async (id: string, item: string) => {
      await row(id).getByRole('button', { name: /^More about / }).click();
      await page.getByRole('menu').getByRole('menuitem', { name: item }).click();
    };

    // 10.02: reading, with New schedule alone.
    await expect(page.getByText('Reading the schedules', { exact: true })).toBeVisible();
    await expect(line).toHaveText('Hermes');
    await expect(page.getByRole('button', { name: 'Refresh' })).toHaveCount(0);
    await stepShot(page, '01-reading');

    // 10.01, 10.06, 10.21: the rows.
    hermes.set('up');
    await expect(line).toHaveText('6 schedules · 5 active');
    seen.answeredByTheSpec = await answerForTheEngine(app, page, hermes.port);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(line).toHaveText('6 schedules · 5 active', { timeout: 60_000 });
    await expect(row('audit')).toContainText('every day at 03:00');
    await expect(row('audit')).toContainText(/next in 5h 1[01]m/);
    await expect(row('audit')).toContainText('last ok · 00:00 · 4m 10s');
    await expect(row('triage')).toContainText('every 30 minutes');
    await expect(row('notes')).toContainText('Mondays at 09:00');
    await expect(row('notes').locator('[data-schedule-state]')).toHaveText('paused');
    await expect(row('notes')).not.toContainText('next');
    await expect(row('backup')).toContainText('last failed · 00:00 · NAS offline');
    await expect(row('backup')).not.toContainText('backup.py');
    await expect(row('invoices')).toContainText('on the 1st of each month at 07:00');
    await expect(row('digest')).toContainText('every 6 hours');
    await expect(row('digest').locator('[data-schedule-state]')).toHaveText(/^running · (3[89]|[45]\ds|1m)/);
    await expect(row('digest').getByRole('button', { name: 'Run now' })).toBeDisabled();
    seen.rows = await page.locator('[data-schedule]').allInnerTexts();
    await stepShot(page, '02-rows');

    // 10.05: Hermes stops answering. The rows stay, their buttons greyed, and Retry brings it back.
    hermes.set('down');
    await page.getByRole('button', { name: 'Refresh' }).click();
    const band = page.getByRole('alert').filter({ hasText: 'Hermes does not answer' });
    await expect(band).toContainText(`127.0.0.1:${hermes.port}`);
    await expect(line).toHaveText(/^6 schedules · read at \d\d:\d\d$/);
    await expect(row('audit')).toBeVisible();
    await expect(row('audit').getByRole('button', { name: 'Run now' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'New schedule' })).toBeDisabled();
    await stepShot(page, '03-no-answer');
    hermes.set('up');
    await band.getByRole('button', { name: 'Retry' }).click();
    await expect(line).toHaveText('6 schedules · 5 active');
    await expect(band).toHaveCount(0);

    // 10.04: signed out.
    hermes.set('signed-out');
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.getByText('Signed out of Hermes', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in to Hermes' })).toBeVisible();
    await expect(page.locator('[data-schedule]')).toHaveCount(0);
    await stepShot(page, '04-signed-out');
    hermes.set('up');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(line).toHaveText('6 schedules · 5 active', { timeout: 60_000 });

    // Run now, Pause, Resume: what Hermes received, on the profile that holds the schedule.
    await row('audit').getByRole('button', { name: 'Run now' }).click();
    await expect.poll(() => asked('POST', '/api/cron/jobs/audit/trigger').length).toBe(1);
    expect(asked('POST', '/api/cron/jobs/audit/trigger')[0].query).toEqual({ profile: 'ops' });
    await inMenu('audit', 'Pause');
    await expect(row('audit').locator('[data-schedule-state]')).toHaveText('paused');
    await expect(line).toHaveText('6 schedules · 4 active');
    await inMenu('audit', 'Resume');
    await expect(row('audit').locator('[data-schedule-state]')).toHaveText('active');

    // 10.07: the menu, with the count of past runs.
    await row('triage').getByRole('button', { name: /^More about / }).click();
    const menu = page.getByRole('menu');
    await expect(menu.getByRole('menuitem')).toHaveText([/^Edit$/, /^Pause$/, /^Past runs\s*12$/, /^Duplicate$/, /^Delete$/]);
    await stepShot(page, '05-menu');

    // 10.13: the past runs.
    await menu.getByRole('menuitem', { name: 'Past runs' }).click();
    const panel = page.getByRole('complementary', { name: 'Kanban triage sweep' });
    await expect(panel).toContainText('every 30 minutes · writer · 12 runs');
    await expect(panel.locator('[data-run]')).toHaveCount(5);
    await expect(panel.locator('[data-run]').first()).toContainText('52s');
    await expect(panel.locator('[data-run]').nth(2)).toContainText('2m 01s');
    await expect(panel.locator('[data-run]').nth(4)).toContainText('skipped');
    seen.runs = await panel.locator('[data-run]').allInnerTexts();
    await stepShot(page, '06-past-runs');
    await panel.getByRole('button', { name: 'Show 7 more' }).click();
    await expect(panel.locator('[data-run]')).toHaveCount(12);
    await panel.getByRole('radio', { name: 'Failed' }).click();
    await expect(panel.locator('[data-run]')).toHaveCount(1);
    await expect(panel.locator('[data-run]')).toContainText('The Docs board did not answer.');
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    // 10.11: a new one, by the three choices, given to a profile.
    await page.getByRole('button', { name: 'New schedule' }).click();
    await expect(dialog.getByRole('heading', { name: 'New schedule' })).toBeVisible();
    const create = dialog.getByRole('button', { name: 'Create' });
    await expect(create, 'nothing to run yet').toBeDisabled();
    await field('Name').fill('Morning standup notes');
    await field('Prompt').fill('Summarise the merged PRs of yesterday');
    await dialog.getByRole('button', { name: /^Given to/ }).click();
    const givenTo = page.getByRole('menu', { name: 'Given to' });
    await expect(givenTo).toContainText('Hermes profiles');
    await expect(givenTo, 'no heading over nothing').not.toContainText('Agents');
    await expect(givenTo.getByRole('menuitemradio')).toHaveText(['default', 'ops', 'writer']);
    await stepShot(page, '07-given-to');
    await givenTo.getByRole('menuitemradio', { name: 'writer' }).click();
    await dialog.getByRole('radio', { name: 'Every week on' }).click();
    for (const day of ['Tue', 'Wed']) await dialog.getByRole('button', { name: day }).click();
    await field('Time').fill('8:45');
    await stepShot(page, '08-new');
    await create.click();
    await expect(dialog).toHaveCount(0);
    const [made] = asked('POST', '/api/cron/jobs');
    expect(made.query).toEqual({ profile: 'writer' });
    expect(made.body).toMatchObject({ name: 'Morning standup notes', prompt: 'Summarise the merged PRs of yesterday', schedule: '45 8 * * 1,2,3' });
    await expect(line).toHaveText('7 schedules · 6 active');
    await expect(page.locator('[data-schedule]').last()).toContainText('Mon, Tue, Wed at 08:45');

    // 10.09, 10.10: an edit; under a minute is refused before Hermes is asked.
    await inMenu('triage', 'Edit');
    await expect(dialog.getByRole('heading', { name: 'Edit schedule' })).toBeVisible();
    await expect(dialog.getByRole('radio', { name: 'Every … minutes' })).toBeChecked();
    await expect(field('Minutes')).toHaveValue('30');
    await field('Minutes').fill('0');
    await expect(dialog.getByText('At least 1 minute.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await stepShot(page, '09-under-a-minute');
    await field('Minutes').fill('45');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    expect(asked('PUT', '/api/cron/jobs/triage')[0]).toMatchObject({ query: { profile: 'writer' }, body: { updates: { schedule: 'every 45m' } } });
    await expect(row('triage')).toContainText('every 45 minutes');

    // 10.30: the 1st of the month is said in words, none of the three is chosen, and a new name leaves it where it is.
    await inMenu('invoices', 'Edit');
    await expect(dialog).toContainText('on the 1st of each month at 07:00');
    for (const choice of ['Every day at', 'Every week on', 'Every … minutes']) await expect(dialog.getByRole('radio', { name: choice })).not.toBeChecked();
    await stepShot(page, '10-kept');
    await field('Name').fill('Invoices to accounting');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog).toHaveCount(0);
    expect(asked('PUT', '/api/cron/jobs/invoices').map((r: { body: unknown }) => r.body)).toEqual([{ updates: { name: 'Invoices to accounting' } }]);
    await expect(row('invoices')).toContainText('on the 1st of each month at 07:00');

    // Hermes's own refusal stays in the dialog, with what was typed.
    await inMenu('notes', 'Edit');
    // Deleted in Hermes meanwhile: the dialog keeps the one it was opened on.
    hermes.jobs.splice(hermes.jobs.findIndex((job: { id: string }) => job.id === 'notes'), 1);
    await field('Name').fill('Release notes');
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(dialog.getByRole('alert')).toHaveText('Job not found');
    await expect(field('Name')).toHaveValue('Release notes');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    // Duplicate opens a new one, filled in.
    await inMenu('backup', 'Duplicate');
    await expect(dialog.getByRole('heading', { name: 'New schedule' })).toBeVisible();
    await expect(field('Name')).toHaveValue('Backup of the gateway');
    await expect(field('Time')).toHaveValue('01:30');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);

    // 10.12: Delete asks first, and says what goes with it.
    await inMenu('triage', 'Delete');
    await expect(dialog.getByRole('heading', { name: 'Delete Kanban triage sweep?' })).toBeVisible();
    await expect(dialog).toContainText('Hermes stops running it. Its 12 past runs go with it.');
    await stepShot(page, '11-delete');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    expect(asked('DELETE', '/api/cron/jobs/triage')).toHaveLength(0);
    await inMenu('triage', 'Delete');
    await dialog.getByRole('button', { name: 'Delete' }).click();
    await expect(row('triage')).toHaveCount(0);
    expect(asked('DELETE', '/api/cron/jobs/triage')).toHaveLength(1);

    // 10.08: none left. The three rows drawn are no schedule.
    hermes.jobs.splice(0);
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(line).toHaveText('0 schedules');
    await expect(page.locator('[data-schedule]')).toHaveCount(0);
    seen.empty = await words(page, '[data-schedules]');
    await stepShot(page, '12-none');

    expect(errors).toEqual([]);
  } finally {
    recordValues({ ...seen, requests: hermes.requests, errors });
    await app.close();
    await hermes.close();
    await removeHome(home);
  }
});

test('Schedules: no Hermes set up is said as such, with the way to set it up', async () => {
  test.setTimeout(180_000);
  const home = sandboxHome(null);
  const app = await launch(home, 32066);
  const errors: string[] = [];
  try {
    const page = await openSchedules(app, errors);
    await expect(page.getByText('Hermes is not set up', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-schedules-line]')).toHaveText('Hermes');
    await expect(page.getByRole('button', { name: 'New schedule' })).toHaveCount(0);
    await stepShot(page, 'not-set-up');
    await page.getByRole('button', { name: 'Set up Hermes' }).click();
    await expect(page).toHaveURL(/\/settings/);
    expect(errors).toEqual([]);
  } finally {
    recordValues({ errors });
    await app.close();
    await removeHome(home);
  }
});
