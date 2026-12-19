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
