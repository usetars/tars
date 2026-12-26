/**
 * Le deroulement du banc live de la matrice 2.1.1 pour une CLI : bac, application, agents, puis chaque ligne
 * outillee de e2e/qa-matrice/lignes/, et les artefacts du run (dont le modele qui a vraiment repondu).
 */
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome } from '../fixture.mjs';
import { DEV_URL, apiPort } from '../ports.mjs';
import {
  apprendreSecrets, buildReport, claudeSurEndpoint, comptePrete, copierSessions, demarrables, ecrireTotal, masquer, plain, planCli, portDuBanc, redactSecrets, renderMarkdown, renderSummary, rendreComptes, seedSandbox,
  type AgentSpec, type CliEntry, type CliPlan, type CliReport, type CoupleState, type Matrice, type Seeded, type Update,
} from './matrix-live';
import { erreurMasquee, noterBac, porteUnJeton, programmeDe, surveiller } from './rien-de-garde.mjs';
import { noterEnvoi } from './sessions';
import { ligneDe, lignesOutillees, modeleQuiARepondu, type CellCheck, type LigneContexte, type ModuleLigne } from './lignes';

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
  const live = process.env.TARS_CLI_MATRIX_LIVE === '1';
  // Un compte ou une cle est toujours en jeu, et rien ne se masque dans une trace.
  if (live && process.env.E2E_TRACE === 'on') throw new Error('E2E_TRACE=on : un run live n enregistre pas de trace');
  const explicitPort = (process.env.TARS_CLI_MATRIX_API_PORT ?? process.env.MEL_PORT ?? '').trim();
  return {
    live,
    cli: (process.env.TARS_CLI_MATRIX_CLI ?? '').trim(),
    newInterface,
    delegateS: whole('TARS_CLI_MATRIX_DELEGATE_S', 240),
    timeoutMin: whole('TARS_CLI_MATRIX_TIMEOUT_MIN', 60),
    // Hors du banc, une variable de travers n'arrete pas la collecte des autres specs.
    apiPort: live ? portDuBanc(explicitPort, apiPort(newInterface ? 31426 : 31425)) : '',
    claudeToken: claudeSurEndpoint() ? '' : (process.env.TARS_CLI_MATRIX_CLAUDE_TOKEN ?? '').trim(),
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

/** La commande qui rejoue ce run, avec les noms des variables et jamais leurs valeurs. */
export function reproduceText(entry: CliEntry, env: MatrixEnv): string {
  return [
    `# matrice 2.1.1, CLI ${entry.cli}, ${env.newInterface ? 'nouvelle interface' : 'ancienne interface'}`,
    '# variables : E2E_MATRIX=1 TARS_CLI_MATRIX_LIVE=1 TARS_CLI_MATRIX_CLI=<cli>',
    '# plus TARS_CLI_MATRIX_ENDPOINT_URL, _ID et _KEY pour codex et qwen-code, TARS_CLI_MATRIX_CLAUDE_TOKEN pour claude (ou TARS_CLI_MATRIX_CLAUDE_VIA=endpoint),',
    '# TARS_CLI_MATRIX_GROK_HOME pour grok et TARS_CLI_MATRIX_ANTIGRAVITY_HOME pour antigravity : le dossier du compte',
    `E2E_MATRIX=1 TARS_CLI_MATRIX_LIVE=1 TARS_CLI_MATRIX_CLI=${entry.cli} npx playwright test e2e/cli-matrix.live.spec.ts --project=matrix`,
    '',
  ].join('\n');
}

/** Les artefacts d'une CLI : values.json (le tableau par CLI et par ligne), matrix.json, matrix.md, summary.txt, reproduce.txt ; et le total du run. */
export function writeArtifacts(
  testInfo: TestInfo, report: CliReport, entry: CliEntry, matrice: Matrice, env: MatrixEnv, cells: CellCheck[],
): void {
  const out = testInfo.outputPath();
  fs.mkdirSync(out, { recursive: true });
  const summary = renderSummary([report]);
  const markdown = renderMarkdown([report], { date: new Date().toISOString() });
  console.log(redactSecrets(summary));
  recordValues(masquer({
    clis: [report], cli: entry.cli, newInterface: env.newInterface, summary, markdown,
    cells: cells.map((c) => ({ ...c, detail: redactSecrets(plain(c.detail)).slice(0, 400) })),
  }));
  fs.writeFileSync(path.join(out, 'matrix.json'), redactSecrets(JSON.stringify([report], null, 2)));
  fs.writeFileSync(path.join(out, 'matrix.md'), redactSecrets(markdown));
  fs.writeFileSync(path.join(out, 'summary.txt'), redactSecrets(summary));
  fs.writeFileSync(path.join(out, 'reproduce.txt'), reproduceText(entry, env));
  ecrireTotal(testInfo.project.outputDir, matrice.clis.map((c) => c.cli), env.cli);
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
  stop(id: string): Promise<unknown>;
  sendInput(p: { id: string; input: string }): Promise<unknown>;
} } };

/** Les trois gestes du banc sur un agent : son etat, son ecran, la frappe dans son terminal. */
export const agentView = (page: Page) => {
  const get = (id: string) => page.evaluate((i) => (window as unknown as Api).electronAPI.agent.get(i), id);
  const type = (id: string, input: string) => page.evaluate((p) => (window as unknown as Api).electronAPI.agent.sendInput(p), { id, input });
  const screen = async (id: string) => plain(((await get(id))?.output ?? []).join(''));
  return { get, type, screen };
};

/**
 * L'ecran d'un agent pour un artefact ; jamais quand un compte est prete. Lu avant d'etre mis a plat et raccourci : apres, plus
 * rien ne dit ou ses lignes etaient coupees, et un jeton coupe y passerait.
 */
export const ecranGarde = async (api: ReturnType<typeof agentView>, id: string): Promise<string> => {
  if (comptePrete()) return '(ecran non garde : un compte est prete au banc)';
  const brut = redactSecrets(((await api.get(id))?.output ?? []).join(''));
  return porteUnJeton(brut) ? '(ecran non garde : il porte un jeton)' : redactSecrets(await api.screen(id));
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

const tourne = (v: AgentView | null | undefined) => v?.cliRunning === true && !v?.launching;
const etatDe = (v: AgentView | null | undefined) =>
  (v ? `cliRunning ${String(v.cliRunning)}, launching ${String(v.launching)}, status ${String(v.status)}` : 'agent introuvable');

/** Demarre des agents, attend leurs CLI, et rend par id pourquoi ceux qui manquent n'ont pas demarre. */
export async function demarrer(page: Page, api: ReturnType<typeof agentView>, ids: string[]): Promise<Record<string, string>> {
  const started: Record<string, unknown> = {};
  for (const id of ids) {
    try { started[id] = await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id); }
    catch (err) { started[id] = { error: String(err) }; }
  }
  const views = await waitStarted(page, api.get, ids);
  const absents = ids.filter((id) => !tourne(views.get(id)));
  if (!absents.length) await waitReady(page, api, ids);
  return Object.fromEntries(absents.map((id) => [id, startError(started[id]) || etatDe(views.get(id))]));
}

/** Arrete des agents et attend que leurs CLI soient parties, 20 s au plus. */
export async function arreter(page: Page, api: ReturnType<typeof agentView>, ids: string[]): Promise<void> {
  for (const id of ids) await page.evaluate((i) => (window as unknown as Api).electronAPI.agent.stop(i), id);
  await attendre(page, async () => (await Promise.all(ids.map((id) => api.get(id)))).every((v) => !v?.cliRunning), 20_000);
}

/** L'application parle sur sa sortie : ses lignes, secrets retires, dans app.log du run. */
export function captureAppLog(app: ElectronApplication, testInfo: TestInfo): void {
  const file = testInfo.outputPath('app.log');
  const write = (chunk: unknown) => { try { fs.appendFileSync(file, redactSecrets(String(chunk))); } catch { /* le run continue */ } };
  app.process().stdout?.on('data', write);
  app.process().stderr?.on('data', write);
}

/** Repasse app.log une fois l'application fermee : ses premieres lignes sont ecrites avant que ses jetons existent. */
function nettoyerAppLog(testInfo: TestInfo): void {
  const file = testInfo.outputPath('app.log');
  if (fs.existsSync(file)) fs.writeFileSync(file, redactSecrets(fs.readFileSync(file, 'utf8')));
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

/** Ce qu'il faut pour lire un rouge ou un illisible : les ecrans entiers, les etats, config.toml de codex, toutes les sessions et agents.json. */
export async function writeDiagnostics(
  testInfo: TestInfo, home: string, api: ReturnType<typeof agentView>, ids: string[],
): Promise<void> {
  const out = testInfo.outputPath();
  fs.mkdirSync(out, { recursive: true });
  const lines: string[] = [];
  for (const id of ids) {
    const view = await api.get(id);
    lines.push(`## ${id} : status ${String(view?.status)}, cliRunning ${String(view?.cliRunning)}, launching ${String(view?.launching)}`);
    lines.push((await ecranGarde(api, id)).slice(-8_000));
    lines.push('');
  }
  fs.writeFileSync(path.join(out, 'screens.txt'), redactSecrets(lines.join('\n')));
  const codexConfig = path.join(home, '.codex', 'config.toml');
  if (fs.existsSync(codexConfig)) fs.writeFileSync(path.join(out, 'codex-config.toml'), redactSecrets(fs.readFileSync(codexConfig, 'utf8')));
  copierSessions(home, out);
}

type Preparation = { agents: AgentSpec[]; projets: string[]; fichiers: Record<string, string> };

const preparerLignes = (plan: CliPlan, matrice: Matrice, home: string, modules: ModuleLigne[]): Preparation => {
  const out: Preparation = { agents: [], projets: [], fichiers: {} };
  for (const module of modules) {
    const prep = module.preparer?.({ plan, home, matrice });
    if (!prep) continue;
    out.agents.push(...(prep.agents ?? []));
    out.projets.push(...(prep.projets ?? []));
    Object.assign(out.fichiers, prep.fichiers ?? {});
  }
  return out;
};

const attendre = async (page: Page, condition: () => Promise<boolean> | boolean, delaiMs: number): Promise<boolean> => {
  const until = Date.now() + delaiMs;
  for (;;) {
    if (await condition()) return true;
    if (Date.now() >= until) return false;
    await page.waitForTimeout(2_000);
  }
};

/** La ligne 1 fait repondre plusieurs CLI ; les autres, la leur seule. */
const modeleDeLigne = (home: string, ligne: number, entry: CliEntry) => modeleQuiARepondu(home, undefined, ligne === 1 ? '' : entry.cli);

const contexteLigne = (
  numero: number, page: Page, api: ReturnType<typeof agentView>, plan: CliPlan, entry: CliEntry,
  env: MatrixEnv, home: string, agents: Record<string, AgentSpec>,
): LigneContexte => ({
  numero, page, api, plan, entry, env, home, projet: plan.project, agents,
  ecran: (id) => ecranGarde(api, id),
  etat: async (id) => (await api.get(id))?.status ?? '',
  envoyer: async (id, texte) => { noterEnvoi(home, id, texte); await api.type(id, texte); await page.waitForTimeout(800); await api.type(id, '\r'); },
  demarrer: (ids) => demarrer(page, api, ids),
  arreter: (ids) => arreter(page, api, ids),
  attendre: (condition, delaiMs) => attendre(page, condition, delaiMs),
  modeleRepondu: () => modeleDeLigne(home, numero, entry),
});

const startupUpdates = (plan: CliPlan, absents: Record<string, string>, screens: Record<string, string>): Record<string, Update> => {
  const out: Record<string, Update> = {};
  const tous = Object.entries(absents).map(([id, pourquoi]) => `${id} : ${pourquoi}`).join(' ; ');
  for (const c of plan.cases.filter((x) => x.etat === 'a jouer')) {
    const id = c.cas.role === 'lead' ? plan.lead.id : plan.worker.id;
    const raison = absents[id] ? `CLI non demarree : ${absents[id]}` : `un autre agent du bac n a pas demarre : ${tous}`;
    out[c.cas.id] = { etat: 'rouge', raison, detail: `${id} : ${raison} ; ecran : ${(screens[id] ?? '').slice(-240)}` };
  }
  return out;
};

/** Joue une CLI : les cas non jouables restent pas joue, sinon un bac, ses agents, chaque ligne outillee et les artefacts. */
export async function runCli(
  electron: Electron, entry: CliEntry, matrice: Matrice, env: MatrixEnv, testInfo: TestInfo,
  lignes: number[] = lignesOutillees(),
): Promise<CliReport> {
  // La ligne 1 fait jouer toutes les CLI que Tars demarre : aucune sans qu'on sache ou est sa connexion.
  for (const c of demarrables(matrice)) programmeDe(c.cli);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-matrix-live-'));
  noterBac(home);
  const modules = lignes.map((n) => ligneDe(n)).filter((m): m is ModuleLigne => !!m);
  const plan = planCli(entry, matrice, home, new Set(lignes));
  if (!plan.playable) {
    const report = buildReport(plan, matrice, {});
    try { writeArtifacts(testInfo, report, entry, matrice, env, []); return masquer(report); }
    finally { await removeHome(home); }
  }
  const prep = preparerLignes(plan, matrice, home, modules);
  let seeded: Seeded | undefined;
  let app: ElectronApplication | undefined;
  const cells: CellCheck[] = [];
  let couples: CoupleState[] | undefined;
  let updates: Record<string, Update> = {};
  const modeles: Record<number, string> = {};
  let finirDApprendre = () => apprendreSecrets(home);
  try {
    seeded = seedSandbox(home, plan, { newInterface: env.newInterface, agents: prep.agents, projets: prep.projets, fichiers: prep.fichiers });
    finirDApprendre = surveiller(home);
    const lancee: ElectronApplication = await launchSandboxed(electron, home, {
      env: {
        NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: env.apiPort, DOROTHY_E2E: '1',
        // Celui de qui lance le banc menerait grok, et le Tars du banc, dans son vrai dossier.
        GROK_HOME: path.join(home, '.grok'),
        ...(env.claudeToken ? { CLAUDE_CODE_OAUTH_TOKEN: env.claudeToken } : {}),
      },
    });
    app = lancee;
    captureAppLog(lancee, testInfo);
    await registerMcp(lancee, home);
    const page: Page = await lancee.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const api = agentView(page);
    const specs = new Map<string, AgentSpec>([[plan.lead.id, plan.lead], [plan.worker.id, plan.worker], ...prep.agents.map((a) => [a.id, a] as const)]);
    const ids = [...specs.keys()];
    const absents = await demarrer(page, api, ids.filter((id) => !specs.get(id)?.differe));
    if (Object.keys(absents).length) {
      const screens = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await ecranGarde(api, id)])));
      updates = startupUpdates(plan, absents, screens);
    } else {
      const agents = Object.fromEntries(specs);
      for (const { ligne } of matrice.lignes) {
        const module = modules.find((m) => m.numero === ligne);
        const cas = plan.cases.filter((c) => c.cas.ligne === ligne && c.etat === 'a jouer');
        if (!module || !cas.length) continue;
        try {
          const issue = await module.jouer(contexteLigne(ligne, page, api, plan, entry, env, home, agents));
          const defaut: Update = { etat: issue.etat, raison: issue.raison, detail: issue.detail };
          for (const c of cas) updates[c.cas.id] = issue.roles?.[c.cas.role] ?? defaut;
          if (issue.cellules) cells.push(...issue.cellules);
          if (issue.couples) couples = issue.couples;
        } catch (err) {
          const detail = redactSecrets(plain(String((err as Error)?.stack ?? err))).slice(0, 400);
          const u: Update = { etat: 'rouge', raison: `ligne ${ligne} interrompue`, detail };
          for (const c of cas) updates[c.cas.id] = u;
        }
        modeles[ligne] = modeleDeLigne(home, ligne, entry);
      }
    }
    apprendreSecrets(home);
    await writeDiagnostics(testInfo, home, api, ids);
    const report = { ...buildReport(plan, matrice, updates, modeles), couples };
    writeArtifacts(testInfo, report, entry, matrice, env, cells);
    // Aucune photo : un jeton s'y verrait, et rien ne peut l'y chercher.
    return masquer(report);
  } catch (err) {
    apprendreSecrets(home);
    const detail = redactSecrets(plain(String((err as Error)?.stack ?? err))).slice(0, 400);
    const update: Update = { etat: 'rouge', raison: 'banc interrompu', detail };
    const tous = Object.fromEntries(plan.cases.filter((c) => c.etat === 'a jouer').map((c) => [c.cas.id, update]));
    const failed = { ...buildReport(plan, matrice, { ...updates, ...tous }, modeles), couples };
    writeArtifacts(testInfo, failed, entry, matrice, env, cells);
    copierSessions(home, testInfo.outputPath());
    throw erreurMasquee(err);
  } finally {
    if (app) await app.close().catch(() => undefined);
    finirDApprendre();
    if (seeded) rendreComptes(seeded);
    nettoyerAppLog(testInfo);
    await removeHome(home);
  }
}
