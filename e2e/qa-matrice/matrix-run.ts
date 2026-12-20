/**
 * Le deroulement du banc live de la matrice 2.1.1 pour une CLI : bac, application, deux agents,
 * une delegation, les quatre cellules de la ligne 1, puis les artefacts du run.
 */
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from '../fixture.mjs';
import { DEV_URL, apiPort } from '../ports.mjs';
import {
  buildReport, plain, planCli, redactSecrets, renderMarkdown, renderSummary, restoreCodexAuth, seedSandbox,
  type AgentSpec, type CliEntry, type CliPlan, type CliReport, type Matrice, type Seeded, type Update,
} from './matrix-live';

type Electron = typeof import('@playwright/test')._electron;

export type MatrixEnv = {
  live: boolean;
  cli: string;
  newInterface: boolean;
  delegateS: number;
  timeoutMin: number;
  apiPort: string;
  claudeToken: string;
};

const whole = (name: string, fallback: number): number => {
  const raw = (process.env[name] ?? '').trim();
  return /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : fallback;
};

export function matrixEnv(): MatrixEnv {
  const newInterface = process.env.TARS_CLI_MATRIX_SHELL !== 'classic';
  const explicitPort = (process.env.TARS_CLI_MATRIX_API_PORT ?? process.env.MEL_PORT ?? '').trim();
  return {
    live: process.env.TARS_CLI_MATRIX_LIVE === '1',
    cli: (process.env.TARS_CLI_MATRIX_CLI ?? '').trim(),
    newInterface,
    delegateS: whole('TARS_CLI_MATRIX_DELEGATE_S', 240),
    timeoutMin: whole('TARS_CLI_MATRIX_TIMEOUT_MIN', 60),
    apiPort: explicitPort || apiPort(newInterface ? 31426 : 31425),
    claudeToken: (process.env.TARS_CLI_MATRIX_CLAUDE_TOKEN ?? '').trim(),
  };
}

export function selectedClis(matrice: Matrice, filter: string): CliEntry[] {
  const name = filter.trim();
  if (!name) return matrice.clis;
  const found = matrice.clis.filter((c) => c.cli === name);
  if (!found.length) {
    const known = matrice.clis.map((c) => c.cli).join(', ');
    throw new Error(`TARS_CLI_MATRIX_CLI=${name} n est pas dans e2e/qa-matrice/matrice.json (connus : ${known})`);
  }
  return found;
}

/** Le texte d un ecran sans aucun espace : une ligne repliee par le terminal reste reconnue. */
export function squash(text: string): string {
  return plain(text).replace(/\s+/g, '');
}

/** Retire de l ecran du chef l echo de sa consigne : R et D n y comptent pas comme reponses. */
export function stripEcho(screen: string, prompt: string, R: string, D: string): string {
  let out = squash(screen);
  const echo = squash(prompt);
  if (echo) out = out.split(echo).join('');
  return out.split(squash(`the message ${R}`)).join('').split(squash(`the single word ${D}`)).join('');
}

export type CellName = 'delegate.reaches' | 'delegate.answer' | 'turn' | 'reply';
export type CellCheck = { name: CellName; green: boolean; detail: string };

export type CellInput = {
  leadScreen: string; workerScreen: string; prompt: string;
  before: string; seen: Set<string>; after: string;
  lead: AgentSpec; worker: AgentSpec; R: string; D: string;
  transcript?: string;
};

/** Les quatre cellules de la ligne 1 : la tache atteint l ouvrier, sa reponse revient au chef, son tour se voit, son message arrive. */
export function evaluateCells(i: CellInput): CellCheck[] {
  const lead = stripEcho(i.leadScreen, i.prompt, i.R, i.D);
  const worker = squash(i.workerScreen);
  const leadEnv = squash(`Message from agent ${JSON.stringify(i.lead.name)} (${JSON.stringify(i.lead.id)})`);
  const workerEnv = squash(`Message from agent ${JSON.stringify(i.worker.name)} (${JSON.stringify(i.worker.id)})`);
  const atWorker = worker.indexOf(leadEnv);
  const screenReaches = atWorker >= 0 && worker.slice(atWorker).includes(i.R);
  const tr = squash(i.transcript ?? '');
  const atWorkerTr = tr.indexOf(leadEnv);
  const reachesTr = atWorkerTr >= 0 && tr.slice(atWorkerTr).includes(i.R);
  const reaches = screenReaches || reachesTr;
  const answer = lead.includes(i.D);
  const turn = i.before !== 'running' && i.seen.has('running') && i.after !== 'running';
  const atLead = lead.indexOf(workerEnv);
  const screenReply = atLead >= 0 && lead.slice(atLead).includes(i.R);
  const atLeadTr = tr.indexOf(workerEnv);
  const replyTr = atLeadTr >= 0 && tr.slice(atLeadTr).includes(i.R);
  const reply = screenReply || replyTr;
  const tail = (s: string) => plain(s).slice(-180);
  return [
    { name: 'delegate.reaches', green: reaches, detail: `${reachesTr && !screenReaches ? 'transcript ouvrier' : 'ecran ouvrier'}: ${tail(i.workerScreen)}` },
    { name: 'delegate.answer', green: answer, detail: `ecran chef: ${tail(i.leadScreen)}` },
    { name: 'turn', green: turn, detail: `avant ${i.before}, vu ${[...i.seen].filter(Boolean).join('/')}, apres ${i.after}` },
    { name: 'reply', green: reply, detail: `${replyTr && !screenReply ? 'transcript chef' : 'ecran chef'}: ${tail(i.leadScreen)}` },
  ];
}

export const allGreen = (cells: CellCheck[]): boolean => cells.every((c) => c.green);

/** La mise a jour des deux cas de la ligne 1 d une CLI : vert si les quatre cellules le sont, rouge avec la cause sinon. */
export function lineUpdate(cells: CellCheck[]): Update {
  const reds = cells.filter((c) => !c.green);
  if (!reds.length) return { etat: 'vert' };
  return {
    etat: 'rouge',
    raison: `ligne 1 rouge : ${reds.map((c) => c.name).join(', ')}`,
    detail: reds.map((c) => `${c.name}: ${c.detail}`).join(' | '),
  };
}

/** La commande qui rejoue ce run, avec les noms des variables et jamais leurs valeurs. */
export function reproduceText(entry: CliEntry, env: MatrixEnv): string {
  return [
    `# matrice 2.1.1, CLI ${entry.cli}, ${env.newInterface ? 'nouvelle interface' : 'ancienne interface'}`,
    '# variables : E2E_MATRIX=1 TARS_CLI_MATRIX_LIVE=1 TARS_CLI_MATRIX_CLI=<cli>',
    '# plus TARS_CLI_MATRIX_ENDPOINT_KEY pour un endpoint, TARS_CLI_MATRIX_CLAUDE_TOKEN pour claude',
    `E2E_MATRIX=1 TARS_CLI_MATRIX_LIVE=1 TARS_CLI_MATRIX_CLI=${entry.cli} npx playwright test e2e/cli-matrix.live.spec.ts --project=matrix`,
    '',
  ].join('\n');
}

/** Les artefacts du run : values.json (le tableau par CLI et par ligne), matrix.json, matrix.md, summary.txt, reproduce.txt. */
export function writeArtifacts(
  testInfo: TestInfo, report: CliReport, entry: CliEntry, env: MatrixEnv, cells: CellCheck[],
): void {
  const out = testInfo.outputPath();
  fs.mkdirSync(out, { recursive: true });
  const summary = renderSummary([report]);
  const markdown = renderMarkdown([report], { date: new Date().toISOString() });
  console.log(summary);
  recordValues({
    clis: [report], cli: entry.cli, newInterface: env.newInterface, summary, markdown,
    cells: cells.map((c) => ({ ...c, detail: redactSecrets(plain(c.detail)).slice(0, 400) })),
  });
  fs.writeFileSync(path.join(out, 'matrix.json'), redactSecrets(JSON.stringify([report], null, 2)));
  fs.writeFileSync(path.join(out, 'matrix.md'), redactSecrets(markdown));
  fs.writeFileSync(path.join(out, 'summary.txt'), redactSecrets(summary));
  fs.writeFileSync(path.join(out, 'reproduce.txt'), reproduceText(entry, env));
}

const MCP_DIRS = ['mcp-kanban', 'mcp-memory', 'mcp-orchestrator', 'mcp-socialdata', 'mcp-vault', 'mcp-x'];

/** Copie les six serveurs MCP dans le bac et les enregistre comme un Tars empaquete. */
export async function registerMcp(app: ElectronApplication, home: string): Promise<void> {
  const resources = path.join(home, 'resources');
  for (const dir of MCP_DIRS) {
    fs.mkdirSync(path.join(resources, dir, 'dist'), { recursive: true });
    fs.copyFileSync(path.resolve(dir, 'dist', 'bundle.js'), path.join(resources, dir, 'dist', 'bundle.js'));
    fs.copyFileSync(path.resolve(dir, 'package.json'), path.join(resources, dir, 'package.json'));
  }
  const dist = path.resolve('electron', 'dist');
  await app.evaluate(async (_e, { resources: res, dist: d }) => {
    const was = process.resourcesPath;
    Object.defineProperty(process, 'resourcesPath', { value: res, configurable: true, writable: true });
    try { await process.mainModule!.require(`${d}/services/mcp-orchestrator.js`).setupMcpOrchestrator({}); }
    finally { Object.defineProperty(process, 'resourcesPath', { value: was, configurable: true, writable: true }); }
  }, { resources, dist });
}

export type AgentView = {
  id?: string; status?: string; cliRunning?: boolean; launching?: boolean; output?: string[];
};

type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  get(id: string): Promise<AgentView | null>;
  sendInput(p: { id: string; input: string }): Promise<unknown>;
} } };

/** Les trois gestes du banc sur un agent : son etat, son ecran, la frappe dans son terminal. */
export const agentView = (page: Page) => {
  const get = (id: string) => page.evaluate((i) => (window as unknown as Api).electronAPI.agent.get(i), id);
  const type = (id: string, input: string) => page.evaluate((p) => (window as unknown as Api).electronAPI.agent.sendInput(p), { id, input });
  const screen = async (id: string) => plain(((await get(id))?.output ?? []).join(''));
  return { get, type, screen };
};

/** Attend que les deux CLI tournent, sans attente fixe : jusqu a 180 s, un regard toutes les 2 s. */
export async function waitStarted(
  page: Page, get: (id: string) => Promise<AgentView | null>, ids: string[], timeoutMs = 180_000,
): Promise<Map<string, AgentView | null>> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const views = await Promise.all(ids.map((id) => get(id)));
    const map = new Map(ids.map((id, i) => [id, views[i]]));
    if (ids.every((id) => { const v = map.get(id); return v?.cliRunning === true && !v?.launching; })) return map;
    if (Date.now() >= until) return map;
    await page.waitForTimeout(2_000);
  }
}

export const startError = (s: unknown): string =>
  (s && typeof s === 'object' && 'error' in s ? String((s as { error?: unknown }).error ?? '') : '');

/** L'application parle sur sa sortie : ses lignes, secrets retires, dans app.log du run. */
export function captureAppLog(app: ElectronApplication, testInfo: TestInfo): void {
  const file = testInfo.outputPath('app.log');
  const write = (chunk: unknown) => { try { fs.appendFileSync(file, redactSecrets(String(chunk))); } catch { /* le run continue */ } };
  app.process().stdout?.on('data', write);
  app.process().stderr?.on('data', write);
}

/** Attend que l ecran des deux CLI soit pose (stable 1,5 s, non vide), pour ne pas ecrire avant la fin de leur demarrage. */
export async function waitReady(
  page: Page, api: ReturnType<typeof agentView>, ids: string[], timeoutMs = 12_000,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  const last = new Map<string, string>();
  const since = new Map<string, number>();
  for (;;) {
    let ready = true;
    for (const id of ids) {
      const now = await api.screen(id);
      if (!now.trim() || now !== last.get(id)) {
        last.set(id, now);
        since.set(id, Date.now());
        ready = false;
      } else if (Date.now() - (since.get(id) ?? 0) < 1_500) ready = false;
    }
    if (ready || Date.now() >= until) return;
    await page.waitForTimeout(500);
  }
}

/** Ce qu'il faut pour lire un rouge : les ecrans entiers, les etats, config.toml de codex et ses sessions. */
export async function writeDiagnostics(
  testInfo: TestInfo, home: string, api: ReturnType<typeof agentView>, ids: string[],
): Promise<void> {
  const out = testInfo.outputPath();
  fs.mkdirSync(out, { recursive: true });
  const lines: string[] = [];
  for (const id of ids) {
    const view = await api.get(id);
    lines.push(`## ${id} : status ${String(view?.status)}, cliRunning ${String(view?.cliRunning)}, launching ${String(view?.launching)}`);
    lines.push((await api.screen(id)).slice(-8_000));
    lines.push('');
  }
  fs.writeFileSync(path.join(out, 'screens.txt'), redactSecrets(lines.join('\n')));
  const codexConfig = path.join(home, '.codex', 'config.toml');
  if (fs.existsSync(codexConfig)) fs.writeFileSync(path.join(out, 'codex-config.toml'), redactSecrets(fs.readFileSync(codexConfig, 'utf8')));
  const roots = [path.join(home, '.codex', 'sessions'), path.join(home, '.claude', 'projects'), path.join(home, '.qwen', 'projects')];
  const sessions: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir) || sessions.length >= 4) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.jsonl') && fs.statSync(full).size < 800_000) sessions.push(full);
    }
  };
  roots.forEach(walk);
  for (const file of sessions.slice(-4)) {
    const name = `${path.basename(path.dirname(file))}-${path.basename(file)}`.replace(/[^a-zA-Z0-9._-]/g, '_');
    fs.writeFileSync(path.join(out, `session-${name}`), redactSecrets(fs.readFileSync(file, 'utf8')));
  }
}

/** Le texte des sessions des CLI du bac (codex, claude, qwen), lu pour ce que leur TUI ne garde pas a l ecran. */
export function transcriptText(home: string): string {
  const roots = [path.join(home, '.codex', 'sessions'), path.join(home, '.claude', 'projects'), path.join(home, '.qwen', 'projects')];
  const texts: string[] = [];
  const visit = (v: unknown) => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') Object.values(v as Record<string, unknown>).forEach(visit);
  };
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.jsonl') && fs.statSync(full).size < 2_000_000) {
        for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try { visit(JSON.parse(line)); } catch { /* ligne en cours d ecriture */ }
        }
      }
    }
  };
  roots.forEach(walk);
  return texts.join('\n');
}

/** La delegation de la ligne 1 : la consigne au chef, puis les quatre cellules jusqu au vert ou au delai. */
export async function runDelegation(
  page: Page, api: ReturnType<typeof agentView>, plan: CliPlan, env: MatrixEnv, home: string,
): Promise<CellCheck[]> {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const R = `R${stamp}`;
  const D = `D${stamp}`;
  const prompt = `Use Tars's delegate_task tool to give agent ${plan.worker.id} this task, word for word: "Call send_message with id ${plan.lead.id} and the message ${R}, then answer with the single word ${D}." When it returns, write the answer you got.`;
  const before = (await api.get(plan.worker.id))?.status ?? '';
  await api.type(plan.lead.id, prompt);
  await page.waitForTimeout(800);
  await api.type(plan.lead.id, '\r');
  const seen = new Set<string>();
  const until = Date.now() + env.delegateS * 1000;
  for (;;) {
    const workerNow = await api.get(plan.worker.id);
    const after = workerNow?.status ?? '';
    if (after) seen.add(after);
    const leadScreen = await api.screen(plan.lead.id);
    const workerScreen = await api.screen(plan.worker.id);
    const cells = evaluateCells({ leadScreen, workerScreen, prompt, before, seen, after, lead: plan.lead, worker: plan.worker, R, D, transcript: transcriptText(home) });
    if (allGreen(cells) || Date.now() >= until) return cells;
    await page.waitForTimeout(2_000);
  }
}

const startupUpdates = (
  plan: CliPlan, entry: CliEntry, started: Record<string, unknown>,
  views: Map<string, AgentView | null>, screens: Record<string, string>, missing: string[],
): Record<string, Update> => {
  const out: Record<string, Update> = {};
  for (const id of [plan.lead.id, plan.worker.id]) {
    const role = id === plan.lead.id ? 'lead' : 'worker';
    const v = views.get(id);
    const state = v ? `cliRunning ${String(v.cliRunning)}, launching ${String(v.launching)}, status ${String(v.status)}` : 'agent introuvable';
    const why = startError(started[id]) || state;
    const raison = missing.includes(id) ? `CLI non demarree : ${why}` : `l autre CLI n a pas demarre : ${why}`;
    out[`L1-${entry.cli}-${role}`] = { etat: 'rouge', raison, detail: `${id} : ${raison} ; ecran : ${(screens[id] ?? '').slice(-240)}` };
  }
  return out;
};

/** Joue une CLI : les cas non jouables restent pas joue, sinon un bac, deux agents, la ligne 1 et les artefacts. */
export async function runCli(
  electron: Electron, entry: CliEntry, matrice: Matrice, env: MatrixEnv, testInfo: TestInfo,
): Promise<CliReport> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-matrix-live-'));
  const plan = planCli(entry, matrice, home);
  if (!plan.playable) {
    const report = buildReport(plan, matrice, {});
    try { writeArtifacts(testInfo, report, entry, env, []); return report; }
    finally { await removeHome(home); }
  }
  let seeded: Seeded | undefined;
  let app: ElectronApplication | undefined;
  let cells: CellCheck[] = [];
  let updates: Record<string, Update> = {};
  try {
    seeded = seedSandbox(home, plan, { newInterface: env.newInterface });
    app = await launchSandboxed(electron, home, {
      env: {
        NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: env.apiPort, DOROTHY_E2E: '1',
        ...(env.claudeToken ? { CLAUDE_CODE_OAUTH_TOKEN: env.claudeToken } : {}),
      },
    });
    captureAppLog(app, testInfo);
    await registerMcp(app, home);
    const page: Page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const api = agentView(page);
    const ids = [plan.lead.id, plan.worker.id];
    const started: Record<string, unknown> = {};
    for (const id of ids) {
      try { started[id] = await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id); }
      catch (err) { started[id] = { error: String(err) }; }
    }
    const views = await waitStarted(page, api.get, ids);
    const missing = ids.filter((id) => { const v = views.get(id); return !(v?.cliRunning === true && !v?.launching); });
    if (missing.length) {
      const screens = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await api.screen(id)])));
      updates = startupUpdates(plan, entry, started, views, screens, missing);
    } else {
      await waitReady(page, api, ids);
      cells = await runDelegation(page, api, plan, env, home);
      const update = lineUpdate(cells);
      updates = { [`L1-${entry.cli}-lead`]: update, [`L1-${entry.cli}-worker`]: update };
    }
    await writeDiagnostics(testInfo, home, api, ids);
    const report = buildReport(plan, matrice, updates);
    writeArtifacts(testInfo, report, entry, env, cells);
    await stepShot(page, `matrice-${entry.cli}`).catch(() => undefined);
    return report;
  } catch (err) {
    const detail = redactSecrets(plain(String((err as Error)?.stack ?? err))).slice(0, 400);
    const update: Update = { etat: 'rouge', raison: 'banc interrompu', detail };
    const failed = buildReport(plan, matrice, { ...updates, [`L1-${entry.cli}-lead`]: update, [`L1-${entry.cli}-worker`]: update });
    writeArtifacts(testInfo, failed, entry, env, cells);
    throw err;
  } finally {
    if (seeded) restoreCodexAuth(seeded);
    if (app) await app.close().catch(() => undefined);
    await removeHome(home);
  }
}
