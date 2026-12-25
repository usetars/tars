import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A pair taken off the owner's list, in the real app with made-up data, over two starts on one sandbox home: the
 * sessions already recorded on it stay, counted, and go only on the owner's word. No screen shows it yet: the window's
 * own calls do (`traces.removePair`, `traces.keptLeftOut`, `traces.removeLeftOut`).
 *
 * How it fails, written before the code:
 * 1. A pair taken off deletes its sessions, or they are not counted, or a sweep or the next start deletes them.
 * 2. Something is deleted for a number smaller than what there is.
 * 3. The sessions of the pair kept go with them, or those named stay.
 * 4. An uncaught error in the page.
 * The artefact: values.json (the counts at each step), a screenshot per start, the app's logs.
 * To run it again: npx playwright test e2e/traces-left-out-stays.spec.ts
 */

type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Group = { harness: string; model: string; sessions: number; from: number; to: number };
type Answer = { ok: boolean; error?: string; deleted?: number; kept?: Group[] };

test('a pair taken off the list keeps its sessions, counted, until the owner deletes them', async () => {
  test.setTimeout(5 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-left-out-stays-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const A = { harness: 'qwen-code', models: 'open-a' };
  const B = { harness: 'qwen-code', models: 'open-b' };
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', traces: { record: true } }, null, 2));

  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  let page: Page;
  const start = async (n: number) => {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: `${DEV_URL}/traces`, DOROTHY_API_PORT: apiPort(32136), DOROTHY_E2E: '1' } });
    const log = test.info().outputPath(`app-${n}.log`);
    app.process().stdout?.on('data', (d) => fs.appendFileSync(log, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(log, d));
    page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState('domcontentloaded');
  };
  const api = <T>(name: string, ...args: unknown[]) =>
    page.evaluate(({ name, args }) => (window as unknown as Api).electronAPI.traces[name](...args), { name, args }) as Promise<T>;
  const sweep = () => app!.evaluate(async (_e, d) => { await process.mainModule!.require(`${d}/services/traces-runtime.js`).sweepTraces(); }, dist);
  const sessions = async () => (await api<{ sessions: Array<{ traceId: string }> }>('list', {})).sessions.map(s => s.traceId).sort();
  const at = Date.now() - 3 * 86_400_000;
  const ALL = ['a-1', 'b-1', 'b-2'];

  try {
    // 1. Two pairs on the list, then one taken off: its two sessions stay, through a sweep and the next start.
    await start(1);
    for (const pair of [A, B]) expect(await api<{ ok: boolean }>('addPair', pair)).toMatchObject({ ok: true });
    await app!.evaluate(async (_e, o) => {
      const store = process.mainModule!.require(`${o.dist}/services/traces-runtime.js`).traceStore();
      for (const [traceId, model, from] of [['a-1', 'open-a', o.at], ['b-1', 'open-b', o.at + 1000], ['b-2', 'open-b', o.at + 2000]] as Array<[string, string, number]>) {
        await store.openTrace({ traceId, projectPath: o.project, agentId: 'a1', agentName: 'A', harness: 'qwen-code', endpointId: 'ep-000001', endpointName: 'E', model, startedAt: from });
        await store.endTrace(traceId, from + 60_000);
      }
    }, { dist, project, at });
    expect(await api<Group[]>('keptLeftOut'), 'both on the list').toEqual([]);
    expect(await api<{ ok: boolean }>('removePair', B)).toMatchObject({ ok: true });
    const first = await api<Group[]>('keptLeftOut');
    keep({ first });
    expect(first, 'its sessions are counted').toEqual([{ harness: 'qwen-code', model: 'open-b', sessions: 2, from: at + 1000, to: at + 2000 }]);
    await sweep();
    expect(await sessions(), 'after a sweep').toEqual(ALL);
    await stepShot(page!, '01-taken-off');
    await app!.close();
    app = undefined;
    await start(2);
    await sweep();
    expect(await sessions(), 'after the next start').toEqual(ALL);
    expect(await api<Group[]>('keptLeftOut'), 'still counted').toEqual(first);

    // 2. A number smaller than what there is: nothing goes, and the counts come back.
    const refused = await api<Answer>('removeLeftOut', first[0], 1);
    keep({ refused });
    expect(refused, 'refused').toMatchObject({ ok: false, kept: first });
    expect(await sessions(), 'nothing went').toEqual(ALL);

    // 3. On the owner's word, those of the pair taken off, and no other.
    const gone = await api<Answer>('removeLeftOut', first[0], 2);
    keep({ gone, left: await sessions(), pageErrors: errors });
    expect(await sessions(), 'only those named').toEqual(['a-1']);
    expect(gone).toEqual({ ok: true, deleted: 2, kept: [] });
    await stepShot(page!, '02-deleted');
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});
