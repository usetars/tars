/**
 * Le modele qui a VRAIMENT repondu : lu dans le journal du relais ou dans les sessions JSONL des CLI du bac,
 * jamais dans matrice.json ni dans agents.json. Un modele n'est retenu que si une reponse a bien ete produite.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fichiersDeSession } from '../sessions';

export const MODELE_NON_PRUVE = 'non prouve';

export type PreuveModele = { modele: string; source: 'relais' | 'session'; fichier: string };

const nomModele = (v: unknown): string => {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  return !s || s === '<synthetic>' || s === 'default' || s === 'unknown' ? '' : s;
};

export function journalRelais(): string {
  return (process.env.TARS_CLI_MATRIX_RELAY_JOURNAL ?? process.env.TARS_CLI_MATRIX_JOURNAL ?? '').trim();
}

/** Les modeles des demandes que le relais a vraiment servies : code 200, reponse non vide, jamais un essai a blanc. */
export function preuvesRelais(file = journalRelais()): PreuveModele[] {
  if (!file || !fs.existsSync(file)) return [];
  const out: PreuveModele[] = [];
  for (const ligne of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!ligne.trim()) continue;
    try {
      const j = JSON.parse(ligne) as { t?: string; modele?: unknown; code?: unknown; sortie?: unknown; faux?: unknown };
      if (j.t !== 'demande' || j.faux === true || Number(j.code) !== 200 || !(Number(j.sortie ?? 0) > 0)) continue;
      const modele = nomModele(j.modele);
      if (modele) out.push({ modele, source: 'relais', fichier: file });
    } catch { /* ligne en cours d ecriture */ }
  }
  return out;
}

const fichiersJsonl = (racine: string): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.jsonl') && fs.statSync(full).size < 4_000_000) out.push(full);
    }
  };
  walk(racine);
  return out;
};

/** Le modele d'une session codex, seulement si un message assistant y figure. */
const modeleCodex = (file: string): string => {
  const modeles: string[] = [];
  let repondu = false;
  for (const ligne of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!ligne.trim()) continue;
    try {
      const j = JSON.parse(ligne) as { type?: string; payload?: Record<string, unknown> };
      const p = j.payload ?? {};
      if (j.type === 'turn_context') { const m = nomModele(p.model); if (m) modeles.push(m); }
      if (j.type === 'event_msg' && p.type === 'thread_settings_applied') {
        const m = nomModele((p.thread_settings as { model?: unknown } | undefined)?.model);
        if (m) modeles.push(m);
      }
      if (j.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
        const contenu = p.content;
        if (Array.isArray(contenu) ? contenu.length > 0 : Boolean(contenu)) repondu = true;
      }
    } catch { /* ligne en cours d ecriture */ }
  }
  return repondu ? (modeles[0] ?? '') : '';
};

/** Le modele d'une session claude ou qwen, lu sur ses enregistrements assistant (jamais `<synthetic>`). */
const modeleAssistant = (file: string): string => {
  for (const ligne of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!ligne.trim()) continue;
    try {
      const j = JSON.parse(ligne) as { type?: string; model?: unknown; message?: { model?: unknown; content?: unknown; parts?: unknown } };
      if (j.type !== 'assistant') continue;
      const m = nomModele(j.model ?? j.message?.model);
      if (m) return m;
    } catch { /* ligne en cours d ecriture */ }
  }
  return '';
};

/** Le modele d'une session de grok, dans le compte de ses jetons : seulement s'il a repondu. */
const modeleGrok = (home: string, file: string): string => {
  try {
    const { session } = JSON.parse(fs.readFileSync(path.join(home, '.grok', 'agent-host', 'sessions', path.basename(file, '.jsonl'), 'usage.json'), 'utf8')) as { session?: { modelCalls?: unknown; primaryModelId?: unknown } };
    return Number(session?.modelCalls ?? 0) > 0 ? nomModele(session?.primaryModelId) : '';
  } catch { return ''; /* pas encore de tour fini */ }
};

/** Le modele d'une conversation d'Antigravity, lu sur une de ses reponses. */
const modeleAgy = (file: string): string => {
  for (const ligne of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!ligne.trim()) continue;
    try {
      const j = JSON.parse(ligne) as { type?: string; model?: unknown };
      const m = j.type === 'PLANNER_RESPONSE' ? nomModele(j.model) : '';
      if (m) return m;
    } catch { /* ligne en cours d ecriture */ }
  }
  return '';
};

/**
 * Toutes les preuves du modele qui a repondu dans ce bac : le relais d'abord, puis les sessions des CLI, ou de la seule
 * CLI nommee : apres la ligne 1, le bac porte aussi les sessions des autres.
 */
export function preuvesModele(home: string, journal = journalRelais(), cli = ''): PreuveModele[] {
  const out = preuvesRelais(journal);
  const de = (nom: string, ...dossier: string[]) => (!cli || cli === nom ? fichiersJsonl(path.join(home, ...dossier)) : []);
  for (const file of de('codex', '.codex', 'sessions')) {
    const m = modeleCodex(file);
    if (m) out.push({ modele: m, source: 'session', fichier: file });
  }
  for (const file of [...de('claude', '.claude', 'projects'), ...de('qwen-code', '.qwen', 'projects')]) {
    const m = modeleAssistant(file);
    if (m) out.push({ modele: m, source: 'session', fichier: file });
  }
  for (const { fichier, cli: sienne } of fichiersDeSession(home)) {
    if ((sienne !== 'grok' && sienne !== 'antigravity') || (cli && cli !== sienne)) continue;
    const m = sienne === 'grok' ? modeleGrok(home, fichier) : modeleAgy(fichier);
    if (m) out.push({ modele: m, source: 'session', fichier });
  }
  return out;
}

/** Le ou les modeles qui ont vraiment repondu, separes par une virgule, ou `non prouve`. */
export function modeleQuiARepondu(home: string, journal = journalRelais(), cli = ''): string {
  const noms = [...new Set(preuvesModele(home, journal, cli).map((p) => p.modele))];
  return noms.length ? noms.join(', ') : MODELE_NON_PRUVE;
}
