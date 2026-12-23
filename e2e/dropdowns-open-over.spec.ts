import { test, expect, _electron as electron, ElectronApplication, Locator, Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, seedSandbox, splashGone, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A picker opens over what is behind it, and never makes it taller (the owner, 18/12: « une seule liste, mais pourquoi
 * le menu déroulant augmente la taille de la fenêtre derrière ?? »).
 *
 * Every picker (`aria-haspopup="listbox"`: the shared Dropdown and MenuPicker) on each page of Settings and in the
 * agent form (New agent with its options open, New team, Edit agent) is opened, one at a time, and:
 *
 * 1. no box that holds its trigger changes size, from the trigger's parent up to <html> (the window, the page, the
 *    card, the dialog): neither its height nor its width, nor, for a box that scrolls (and <html>), its scroll height
 *    or scroll width. A panel absolutely placed inside its control's box grew the scroll height of the page or dialog
 *    that scrolls around it: that is the defect. A box that does not scroll grows nothing on screen by its overflow.
 * 2. its list is wholly inside the window, and on top: the point under each of its four corners and its middle is the
 *    list itself (elementFromPoint), not a box that clips it or a layer drawn over it.
 * 3. the sweep opened pickers at all: at least one on Settings and one in each form (a loop over nothing passes).
 * 4. in each form, Escape with a list open closes the list and leaves the dialog open; the list is drawn inside the
 *    dialog (role="dialog"), so a modal dialog keeps it.
 *
 * Red on the base, where the panel is `absolute` in its control's box: the boxes that scroll around a picker near the
 * bottom of a page or a dialog grow, and the list is clipped by them. Green once the panel is portalled to the body at
 * a fixed place (src/components/ui/FloatingPanel.tsx).
 *
 * Artefact: values.json (every picker, where, its boxes that moved, its list's box and the corners not on top), a
 * picture per area with the last picker open. Reproduce: npx playwright test e2e/dropdowns-open-over.spec.ts
 */

/** Sub-pixel layout rounding is not a box that grew. */
const SLACK = 1;

type Box = { name: string; scrolls: boolean; h: number; w: number; sh: number; sw: number };
type Opened = { area: string; picker: string; moved: string[]; list: { x: number; y: number; w: number; h: number } | null; outside: boolean; covered: string[] };

// One window for the three tests, and the last reads what the first two saw.
test.describe.configure({ mode: 'serial' });

let app: ElectronApplication;
let page: Page;
let sandboxHome: string;
const opened: Opened[] = [];

/** Every box from the trigger's parent up to <html>, named enough to read in a failure. */
function boxesOf(trigger: Locator): Promise<Box[]> {
  return trigger.evaluate((el) => {
    const out: Box[] = [];
    for (let n = el.parentElement; n; n = n.parentElement) {
      const marks = ['data-settings-page-body', 'data-settings-block', 'data-settings-row', 'role', 'aria-label']
        .map(a => n.getAttribute(a) !== null ? `[${a}${n.getAttribute(a) ? `=${n.getAttribute(a)}` : ''}]` : '').join('');
      const cs = getComputedStyle(n);
      const scrolls = n === document.documentElement || /auto|scroll/.test(cs.overflowY) || /auto|scroll/.test(cs.overflowX);
      out.push({ name: `${n.tagName.toLowerCase()}${marks}`, scrolls, h: n.offsetHeight, w: n.offsetWidth, sh: n.scrollHeight, sw: n.scrollWidth });
    }
    return out;
  });
}

/** The open list: its box, whether it leaves the window, and which of its corners and middle another element covers. */
function listOf(p: Page) {
  return p.locator('[role="listbox"]:visible').last().evaluate((el) => {
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const outside = r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1;
    const points: Array<[string, number, number]> = [
      ['top left', r.left + 3, r.top + 3], ['top right', r.right - 3, r.top + 3],
      ['bottom left', r.left + 3, r.bottom - 3], ['bottom right', r.right - 3, r.bottom - 3],
      ['middle', r.left + r.width / 2, r.top + r.height / 2],
    ];
    const covered = points.filter(([, x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return !hit || !el.contains(hit);
    }).map(([where]) => where);
    return { list: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, outside, covered };
  });
}

/** Opens every picker in `scope`, one at a time, and keeps what it saw. Returns how many it opened. */
async function sweep(area: string, scope: Locator): Promise<number> {
  const triggers = scope.locator('[aria-haspopup="listbox"]:visible');
  const count = await triggers.count();
  let done = 0;
  for (let i = 0; i < count; i++) {
    const trigger = triggers.nth(i);
    if (!(await trigger.isVisible().catch(() => false)) || await trigger.isDisabled().catch(() => true)) continue;
    const picker = ((await trigger.getAttribute('aria-label')) || (await trigger.innerText().catch(() => '')) || `#${i}`).replace(/\s+/g, ' ').trim();
    await trigger.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForTimeout(150);
    const before = await boxesOf(trigger);
    await trigger.click({ timeout: 3000 });
    await page.waitForTimeout(200);
    if (await page.locator('[role="listbox"]:visible').count() === 0) {
      opened.push({ area, picker, moved: ['no list opened'], list: null, outside: false, covered: [] });
      continue;
    }
    const after = await boxesOf(trigger);
    const moved = before.flatMap((b, k) => {
      const a = after[k];
      if (!a) return [];
      const d = (b.scrolls ? ['h', 'w', 'sh', 'sw'] as const : ['h', 'w'] as const).filter(key => Math.abs(a[key] - b[key]) > SLACK).map(key => `${key} ${b[key]} -> ${a[key]}`);
      return d.length ? [`${b.name}: ${d.join(', ')}`] : [];
    });
    const seen = await listOf(page);
    opened.push({ area, picker, moved, ...seen });
    done++;
    if (i === count - 1 || done === 1) await stepShot(page, `${area}-${done === 1 ? 'first' : 'last'}-open`.replace(/[^a-z0-9-]+/gi, '-'));
    // The trigger again rather than Escape: on a dialog, Escape closes the dialog too.
    await trigger.click({ timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(120);
  }
  return done;
}

test.beforeAll(async () => {
  sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-dropdowns-'));
  seedSandbox(sandboxHome);
  app = await launchSandboxed(electron, sandboxHome, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31409), DOROTHY_E2E: '1' },
  });
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForLoadState('domcontentloaded');
});

test.afterAll(async () => {
  recordValues({ dropdownsOpened: opened });
  await app?.close();
  await removeHome(sandboxHome);
});

test('every picker of every Settings page opens over the page and grows nothing behind it', async () => {
  test.setTimeout(240_000);
  await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
  const pages = page.getByTestId('settings-nav').locator('[data-settings-page]');
  await expect(pages.first()).toBeVisible({ timeout: 30_000 });
  const ids = await pages.evaluateAll(els => els.map(e => e.getAttribute('data-settings-page') ?? ''));
  let total = 0;
  for (const id of ids) {
    await page.getByTestId('settings-nav').locator(`[data-settings-page="${id}"]`).click();
    await page.waitForTimeout(600);
    total += await sweep(`settings-${id}`, page.locator('[data-settings-page-body]'));
  }
  recordValues({ settingsPages: ids, settingsPickers: total });
  expect(total, 'pickers opened on Settings').toBeGreaterThan(0);
});

test('every picker of the agent form opens over the dialog and grows nothing behind it', async () => {
  test.setTimeout(240_000);
  await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
  const forms: Record<string, number> = {};

  const dialogTitled = (title: string) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
  const escapes: Record<string, { listClosed: boolean; dialogOpen: boolean; listInDialog: boolean }> = {};
  // Escape with a list open: the list closes, the dialog stays; and the list is inside the dialog.
  const escape = async (form: string, dialog: Locator) => {
    const trigger = dialog.locator('[aria-haspopup="listbox"]:visible').first();
    await trigger.click({ timeout: 3000 });
    await page.waitForTimeout(200);
    const listInDialog = await dialog.locator('[role="listbox"]:visible').count() > 0;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    escapes[form] = { listClosed: await page.locator('[role="listbox"]:visible').count() === 0, dialogOpen: await dialog.isVisible(), listInDialog };
  };
  const close = async (dialog: Locator) => {
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click().catch(async () => { await page.keyboard.press('Escape'); });
    await expect(dialog).toHaveCount(0, { timeout: 10_000 });
  };

  await page.getByRole('button', { name: 'New agent', exact: true }).click();
  const agent = dialogTitled('New agent');
  await expect(agent).toBeVisible({ timeout: 30_000 });
  // Its options hold more pickers: opened, so the dialog is at its tallest.
  await agent.getByRole('button', { name: 'Options' }).click().catch(() => {});
  await page.waitForTimeout(300);
  forms['new agent'] = await sweep('new-agent', agent);
  await escape('new agent', agent);
  await close(agent);

  await page.getByRole('button', { name: 'New team', exact: true }).click();
  const team = dialogTitled('New team');
  await expect(team).toBeVisible({ timeout: 30_000 });
  forms['new team'] = await sweep('new-team', team);
  await escape('new team', team);
  await close(team);

  const actions = page.locator('[data-agent-card]').first().getByRole('button', { name: /^Actions for / });
  await expect(actions, 'an agent of the seed, to edit').toBeVisible({ timeout: 30_000 });
  await actions.click();
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const editing = dialogTitled('Edit agent');
  await expect(editing).toBeVisible({ timeout: 30_000 });
  await editing.getByRole('button', { name: 'Options' }).click().catch(() => {});
  await page.waitForTimeout(300);
  forms['edit agent'] = await sweep('edit-agent', editing);
  await escape('edit agent', editing);
  await close(editing);

  recordValues({ formPickers: forms, escapes });
  for (const [form, n] of Object.entries(forms)) expect(n, `pickers opened in ${form}`).toBeGreaterThan(0);
  for (const [form, e] of Object.entries(escapes)) {
    expect.soft(e.listInDialog, `${form}: the list is drawn inside the dialog`).toBe(true);
    expect.soft(e.listClosed, `${form}: Escape closes the list`).toBe(true);
    expect.soft(e.dialogOpen, `${form}: Escape with a list open leaves the dialog open`).toBe(true);
  }
});

test('no picker grew a box behind it, and every list was whole and on top', () => {
  const grew = opened.filter(o => o.moved.length).map(o => `${o.area} « ${o.picker} »: ${o.moved.join('; ')}`);
  const out = opened.filter(o => o.outside).map(o => `${o.area} « ${o.picker} »: list at ${JSON.stringify(o.list)} leaves the window`);
  const under = opened.filter(o => o.covered.length).map(o => `${o.area} « ${o.picker} »: ${o.covered.join(', ')} not on top`);
  recordValues({ grew, outside: out, covered: under, opened: opened.length });
  expect(opened.length, 'pickers opened in all').toBeGreaterThan(0);
  expect(grew, 'boxes behind an open picker that changed size').toEqual([]);
  expect(out, 'lists that leave the window').toEqual([]);
  expect(under, 'lists not on top').toEqual([]);
});
