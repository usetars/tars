/**
 * Quel essai ouvre un vrai compte. Un essai `*.live.spec.ts`, dans tout dossier de e2e/ et sous toute extension que Playwright
 * joue, en ouvre un tant qu'il n'est pas dans SANS_COMPTE : celui qu'on
 * ajoute demain est donc tenu a la regle (./rien-de-garde.mjs) sans que son auteur y pense, et dans le doute rien n'est garde.
 *
 * Un run est reel en entier ou ne l'est pas du tout : playwright.config.ts en decide une fois, d'apres la commande, et le dit a
 * ses processus par E2E_REEL. Un run reel ne joue que des essais reels, et ne garde que du texte relu. Tout autre run les laisse
 * de cote et garde ses traces. Les facons de rater : __tests__/e2e-essais-reels.test.ts.
 */
import fs from 'node:fs';
import path from 'node:path';

const STAND_IN_CLAUDE = 'cle inventee, e2e/live/fake-messages-api.mjs';
const STAND_IN_OPENAI = 'cle inventee, un modele de remplacement sur cette machine';
const HERMES_DE_BANC = 'un Hermes jetable, sans compte ni modele';
/** Les essais live qui n'ont aucun compte, et ce qui repond a la place : lus un par un. @type {Record<string, string>} */
export const SANS_COMPTE = {
  'approve-everywhere.live.spec.ts': STAND_IN_CLAUDE,
  'draft-kept.live.spec.ts': STAND_IN_CLAUDE,
  'effort-in-claude.live.spec.ts': STAND_IN_CLAUDE,
  'first-task-after-a-startup-question.live.spec.ts': STAND_IN_CLAUDE,
  'held-behind-reply.live.spec.ts': STAND_IN_CLAUDE,
  'hermes-webhook.live.spec.ts': HERMES_DE_BANC,
  'kanban-hermes.live.spec.ts': HERMES_DE_BANC,
  'key-provider-start.live.spec.ts': STAND_IN_CLAUDE,
  'kilo-answers.live.spec.ts': STAND_IN_OPENAI,
  'left-fullscreen.live.spec.ts': STAND_IN_CLAUDE,
  'mod-permissions.live.spec.ts': STAND_IN_CLAUDE,
  'mod-rest-pending.live.spec.ts': STAND_IN_CLAUDE,
  'nested-cli-session.live.spec.ts': STAND_IN_CLAUDE,
  'qwen-code-endpoint-limits.live.spec.ts': STAND_IN_OPENAI,
  'qwen-code-leads.live.spec.ts': STAND_IN_OPENAI,
  'start-context-real-clis.live.spec.ts': 'cle inventee, un serveur de l\'essai repond aux trois API',
  'state-mod.live.spec.ts': STAND_IN_CLAUDE,
  'turn-usage.live.spec.ts': STAND_IN_CLAUDE,
  'worker-peer-inbox-others.live.spec.ts': STAND_IN_OPENAI,
  'worker-peer-inbox.live.spec.ts': STAND_IN_CLAUDE,
};

/** Un essai ordinaire qui prend un vrai compte quand cette variable le lui donne. @type {Record<string, string>} */
const AVEC_UNE_VARIABLE = { 'hermes-one-session.spec.ts': 'TARS_HERMES_LIVE_URL' };

/** Les programmes dont l'essai prend la connexion dans le dossier meme de qui le lance, et non dans son bac. @type {Record<string, string[]>} */
export const COMPTES = { 'chrome-without-asking.live.spec.ts': ['claude'] };

/** Tous les essais sous ce dossier, avec les extensions de Playwright. @param {string} dossier */
export const essaisDe = (dossier) => fs.readdirSync(dossier, { recursive: true, withFileTypes: true })
  .filter((e) => !e.isDirectory() && /\.(?:spec|test)\.[cm]?[jt]sx?$/.test(e.name)).map((e) => path.join(e.parentPath, e.name)).sort();

/** Le nom d'un essai depuis e2e/ : les listes d'ici ne disent rien de son homonyme dans un autre dossier. @param {string} fichier */
const nomDe = (fichier) => path.relative(path.resolve('e2e'), path.resolve('e2e', fichier)).split(path.sep).join('/');

/** Les programmes dont cet essai prend la connexion chez qui le lance, ou rien. @param {string} fichier */
export const comptesDe = (fichier) => (Object.hasOwn(COMPTES, nomDe(fichier)) ? COMPTES[nomDe(fichier)] : undefined);

/** @param {string} fichier @param {Record<string, string | undefined>} [env] */
export function estReel(fichier, env = process.env) {
  const nom = nomDe(fichier);
  const variable = AVEC_UNE_VARIABLE[nom];
  return variable ? !!env[variable] : /\.live\.(?:spec|test)\.[cm]?[jt]sx?$/.test(nom) && !Object.hasOwn(SANS_COMPTE, nom);
}

/** La matrice a son propre projet, et sa propre commande. @param {string} fichier */
const deLaMatrice = (fichier) => /^cli-matrix(\.live)?\.spec\.ts$/.test(nomDe(fichier));

/** Les options de `playwright test` dont la valeur est le mot suivant : elle ne nomme pas un essai. */
const AVEC_VALEUR = /^(?:-[cgGj]|--(?:browser|config|global-timeout|grep|grep-invert|last-failed-file|max-failures|output|project|repeat-each|reporter|retries|run-agents|shard|test-list|test-list-invert|timeout|trace|tsconfig|ui-host|ui-port|update-source-method|workers))$/;

/** Les essais que cette commande designe, comme Playwright la lit : une expression, cherchee dans le chemin entier. Sans rien, vide. @param {string[]} args @param {string[]} essais */
function designes(args, essais, sansRien = /** @type {string[]} */ ([])) {
  /** @type {string[]} */
  const mots = [];
  for (let i = args[0] === 'test' ? 1 : 0; i < args.length; i++) {
    if (args[i] === '--') { mots.push(...args.slice(i + 1)); break; }
    if (AVEC_VALEUR.test(args[i])) i++;
    else if (!args[i].startsWith('-')) mots.push(args[i]);
  }
  if (!mots.length) return sansRien;
  const motifs = mots.flatMap((mot) => { try { return [new RegExp(mot.replace(/(:\d+){1,2}$/, ''), 'i')]; } catch { return []; } });
  return essais.filter((f) => motifs.some((m) => m.test(f)));
}

/**
 * Cette commande demande-t-elle un run reel : elle designe des essais, et tous le sont. Se tromper ne laisse rien fuir, dans un
 * sens comme dans l'autre : sans run reel, aucun essai reel ne se joue.
 * @param {string[]} args @param {string[]} essais @param {Record<string, string | undefined>} [env]
 */
export function demandeReelle(args, essais, env = process.env) {
  const vises = designes(args, essais.filter((f) => !deLaMatrice(f)));
  return vises.length > 0 && vises.every((f) => estReel(f, env));
}

/** Le dossier de sortie que nomme cette commande, comme Playwright la lit, ou rien. @param {string[]} args */
export function sortieDe(args) {
  const options = args.includes('--') ? args.slice(0, args.indexOf('--')) : args;
  const dits = options.flatMap((a, i) => (a === '--output' ? options.slice(i + 1, i + 2) : a.startsWith('--output=') ? [a.slice('--output='.length)] : []));
  return dits.length ? path.resolve(dits[dits.length - 1]) : undefined;
}

/** Les essais reels que cette commande jouerait dans un run qui ne l'est pas : ils n'y sont pas, et cela se dit. @param {string[]} args @param {string[]} essais */
export function laissesDeCote(args, essais) {
  return designes(args, essais, essais).filter((f) => estReel(f) && !deLaMatrice(f)).map(nomDe);
}

/** Ces essais-la, et aucun autre, pour `testMatch` et `testIgnore`. @param {string[]} essais */
export function motifDesReels(essais) {
  const noms = essais.filter((f) => estReel(f) && !deLaMatrice(f)).map((f) => nomDe(f).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('/', '[\\\\/]'));
  return noms.length ? new RegExp(`(?:^|[\\\\/])e2e[\\\\/](?:${noms.join('|')})$`) : /(?!)/;
}

/** Ce run est-il reel ? */
export const essaiReel = () => process.env.E2E_REEL === '1';
