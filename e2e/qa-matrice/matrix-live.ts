/**
 * Le banc live de la matrice 2.1.1 : e2e/qa-matrice/matrice.json est la source des cas, une CLI a la fois.
 *
 * TARS_CLI_MATRIX_LIVE=1 lance le banc. TARS_CLI_MATRIX_CLI=<cli> filtre sur une seule CLI (lead et worker).
 * Chaque cas est rapporte vert, rouge ou pas joue avec sa raison : provider missing, requires mac hors macOS,
 * ligne 15 et ligne non outillee ne sont jamais verts. Seule la ligne 1 (le chef delegue, l'ouvrier repond) est
 * outillee a l'etape 1b.
 *
 * Variables lues par le banc, jamais passees a l'application : TARS_CLI_MATRIX_CLI, TARS_CLI_MATRIX_ENDPOINT_KEY
 * (ecrite dans le bac, jamais dans les artefacts), TARS_CLI_MATRIX_ENDPOINT_URL, TARS_CLI_MATRIX_CLAUDE_TOKEN (passee
 * au bac en CLAUDE_CODE_OAUTH_TOKEN), TARS_CLI_MATRIX_<CLI> (chemin d'un binaire), TARS_CLI_MATRIX_API_PORT,
 * TARS_CLI_MATRIX_SHELL (classic pour l'ancienne interface), TARS_CLI_MATRIX_DELEGATE_S, TARS_CLI_MATRIX_TIMEOUT_MIN.
 * Sorties : values.json (tableau par CLI et par ligne), matrix.json, matrix.md, summary.txt, reproduce.txt.
 */
import { test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';

export type Role = 'lead' | 'worker';
export type Etat = 'vert' | 'rouge' | 'pas joue';
export type Cas = {
  id: string; ligne: number; role: Role; via: string; endpoint?: string; model?: string; effort?: string;
  statut: string; raison?: string; provider?: string; requires?: string; preuve?: string;
};
export type Cote = { via?: string; endpoint?: string; model?: string; effort?: string; note?: string };
export type CliEntry = {
  cli: string; nom: string; provider?: string; statut?: string; raison?: string; requires?: string; note?: string;
  lead?: Cote; worker?: Cote; cas: Cas[];
};
export type Matrice = {
  version: number; lisezmoi?: string;
  regles: { endpoint?: string; modeleEndpoint?: string; abonnement?: string; preuve?: string };
  lignes: { ligne: number; titre: string }[];
  clis: CliEntry[];
};

export const MATRICE_FILE = path.resolve('e2e', 'qa-matrice', 'matrice.json');

export function loadMatrice(file = MATRICE_FILE): Matrice {
  const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Matrice;
  if (!Array.isArray(m.clis) || !Array.isArray(m.lignes)) throw new Error(`${file}: clis ou lignes absent`);
  return m;
}

export type CliDef = { bin: string; provider: string; env: string; pathKey: string };
export const CLI_DEF: Record<string, CliDef> = {
  claude: { bin: 'claude', provider: 'claude', env: 'TARS_CLI_MATRIX_CLAUDE', pathKey: 'claude' },
  codex: { bin: 'codex', provider: 'codex', env: 'TARS_CLI_MATRIX_CODEX', pathKey: 'codex' },
  'qwen-code': { bin: 'qwen', provider: 'qwen-code', env: 'TARS_CLI_MATRIX_QWEN', pathKey: 'qwencode' },
  opencode: { bin: 'opencode', provider: 'opencode', env: 'TARS_CLI_MATRIX_OPENCODE', pathKey: 'opencode' },
  pi: { bin: 'pi', provider: 'pi', env: 'TARS_CLI_MATRIX_PI', pathKey: 'pi' },
  grok: { bin: 'grok', provider: 'grok', env: 'TARS_CLI_MATRIX_GROK', pathKey: 'grok' },
  antigravity: { bin: 'agy', provider: 'antigravity', env: 'TARS_CLI_MATRIX_ANTIGRAVITY', pathKey: 'antigravity' },
};

export function which(bin: string): string {
  try { return fs.realpathSync(execFileSync('/usr/bin/which', [bin], { encoding: 'utf8' }).trim()); } catch { return ''; }
}

export function resolveBin(cli: string): string {
  const def = CLI_DEF[cli];
  if (!def) return '';
  const fromEnv = (process.env[def.env] ?? '').trim();
  if (fromEnv) { try { return fs.realpathSync(fromEnv); } catch { return ''; } }
  return which(def.bin);
}

export type Classification = { etat: 'a jouer' | 'pas joue'; raison: string };

/** Ce que matrice.json dit d'un cas, sans rien jouer : jamais vert. */
export function classify(cas: Cas, cli: CliEntry, platform = process.platform): Classification {
  if (cas.ligne === 15) return { etat: 'pas joue', raison: cas.raison ?? 'modele local a installer sur la VM' };
  if (cas.provider === 'missing' || cli.provider === 'missing') return { etat: 'pas joue', raison: cas.raison ?? cli.raison ?? 'fournisseur absent' };
  if ((cas.requires === 'mac' || cli.requires === 'mac') && platform !== 'darwin') return { etat: 'pas joue', raison: 'mac seulement' };
  if (cas.statut !== 'a jouer') return { etat: 'pas joue', raison: cas.raison ?? 'statut pas joue dans matrice.json' };
  if (cas.ligne !== 1) return { etat: 'pas joue', raison: 'ligne non outillee a l etape 1b (seule la ligne 1 est jouee)' };
  return { etat: 'a jouer', raison: '' };
}

/** Retire des textes toute valeur de secret connue du processus. */
export function redactSecrets(text: string): string {
  const names = ['TARS_CLI_MATRIX_ENDPOINT_KEY', 'TARS_CLI_MATRIX_CLAUDE_TOKEN', 'TARS_TESTS_KEY_1', 'TARS_TESTS_KEY_2', 'TARS_TESTS_KEY_3', 'CLAUDE_CODE_OAUTH_TOKEN'];
  let out = text;
  for (const name of names) {
    const value = (process.env[name] ?? '').trim();
    if (value.length >= 8) out = out.split(value).join('<secret>');
  }
  return out;
}

export const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\s+/g, ' ');

export type AgentSpec = { id: string; name: string; role: Role; provider: string; cliPath: string; project: string; model?: string; effort?: string; endpointId?: string };
export type CaseResult = { cas: Cas; etat: 'a jouer' | Etat; raison: string; detail?: string };
export type CliPlan = {
  entry: CliEntry; def: CliDef; bin: string; project: string; playable: boolean; endpointUrl: string;
  cases: CaseResult[]; lead: AgentSpec; worker: AgentSpec;
};

export function planCli(entry: CliEntry, matrice: Matrice, home: string): CliPlan {
  const def = CLI_DEF[entry.cli] ?? { bin: entry.cli, provider: entry.cli, env: `TARS_CLI_MATRIX_${entry.cli.toUpperCase()}`, pathKey: entry.cli };
  const bin = resolveBin(entry.cli);
  const project = path.join(home, 'projects', entry.cli);
  const cases: CaseResult[] = entry.cas.map((cas) => { const k = classify(cas, entry); return { cas, etat: k.etat, raison: k.raison }; });
  const aJouer = cases.filter((c) => c.etat === 'a jouer');
  let playable = aJouer.length > 0;
  const blockAll = (raison: string) => { playable = false; for (const c of aJouer) { c.etat = 'pas joue'; c.raison = raison; } };
  if (playable && !bin) blockAll(`binaire ${def.bin} absent (${def.env} ou PATH)`);
  const needsEndpoint = aJouer.some((c) => c.cas.via === 'endpoint');
  const endpointId = aJouer.find((c) => c.cas.via === 'endpoint')?.cas.endpoint ?? entry.lead?.endpoint ?? matrice.regles.endpoint ?? '';
  if (playable && needsEndpoint && !(process.env.TARS_CLI_MATRIX_ENDPOINT_KEY ?? '').trim()) blockAll(`cle endpoint ${endpointId} absente (TARS_CLI_MATRIX_ENDPOINT_KEY)`);
  const endpointUrl = (process.env.TARS_CLI_MATRIX_ENDPOINT_URL ?? 'https://models.tars.cloud/v1').trim();
  const spec = (role: Role): AgentSpec => {
    const c = entry.cas.find((x) => x.role === role);
    const side = entry[role];
    const via = c?.via ?? side?.via;
    const model = c?.model ?? side?.model;
    const effort = c?.effort ?? side?.effort;
    const endpointId = via === 'endpoint' ? (c?.endpoint ?? side?.endpoint ?? (matrice.regles.endpoint ?? '')) : undefined;
    return {
      id: `mx-${entry.cli}-${role}`, name: `${entry.cli} ${role}`, role, provider: def.provider, cliPath: bin, project,
      ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(endpointId ? { endpointId } : {}),
    };
  };
  return { entry, def, bin, project, playable, endpointUrl, cases, lead: spec('lead'), worker: spec('worker') };
}
