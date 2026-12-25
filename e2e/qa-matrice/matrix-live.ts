/**
 * Le banc live de la matrice 2.1.1 : e2e/qa-matrice/matrice.json est la source des cas, une CLI a la fois.
 *
 * TARS_CLI_MATRIX_LIVE=1 lance le banc. TARS_CLI_MATRIX_CLI=<cli> filtre sur une seule CLI, chef et ouvrier.
 * Chaque cas est rapporte vert, rouge ou pas joue avec sa raison : fournisseur absent, compte non donne, sessions que le banc
 * ne lit pas (./sessions.ts), ligne 15 et ligne non outillee ne sont jamais verts. Une ligne est outillee quand
 * e2e/qa-matrice/lignes/ en fournit le module ; le rapport porte aussi `modeleRepondu`, lu dans le journal du relais ou
 * les sessions des CLI, jamais dans la configuration.
 *
 * Variables lues par le banc, jamais passees a l'application : TARS_CLI_MATRIX_CLI ; TARS_CLI_MATRIX_ENDPOINT_URL,
 * TARS_CLI_MATRIX_ENDPOINT_ID et TARS_CLI_MATRIX_ENDPOINT_KEY, sans valeur par defaut, sans lesquelles codex et qwen ne
 * sont pas joues (ecrites dans le bac, jamais dans les artefacts) ; TARS_CLI_MATRIX_CLAUDE_TOKEN, sans lequel claude ne
 * l'est pas (passee au bac en CLAUDE_CODE_OAUTH_TOKEN), ou TARS_CLI_MATRIX_CLAUDE_VIA=endpoint, qui joue claude sur
 * l'endpoint et sans compte ; TARS_CLI_MATRIX_<CLI> (chemin d'un binaire) ;
 * TARS_CLI_MATRIX_GROK_HOME et TARS_CLI_MATRIX_ANTIGRAVITY_HOME (le dossier du compte, voir COMPTES) ;
 * TARS_CLI_MATRIX_API_PORT (jamais celui du Tars installe) ; TARS_CLI_MATRIX_SHELL (classic pour l'ancienne interface) ;
 * TARS_CLI_MATRIX_DELEGATE_S, TARS_CLI_MATRIX_TIMEOUT_MIN, TARS_CLI_MATRIX_RELAY_JOURNAL.
 * Une ligne dont une session n'a pas pu etre lue est « illisible » : ni verte ni rouge, et le run echoue.
 * Sorties : values.json (tableau par CLI et par ligne), matrix.json, matrix.md, summary.txt, reproduce.txt.
 */
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { fichiersDeSession, lireBac, sessionsLues } from './sessions';
import type { Session } from './sessions';

export type Role = 'lead' | 'worker';
export type Etat = 'vert' | 'rouge' | 'illisible' | 'pas joue';
export type Cas = {
  id: string; ligne: number; role: Role; via: string; model?: string; effort?: string;
  statut: string; raison?: string; provider?: string; requires?: string; preuve?: string;
  /** Un defaut connu de Tars : la CLI le joue avec elle-meme, ou il sort rouge sous ce nom ; les autres ne jouent pas avec elle dans ce role. */
  defaut?: string;
};
export type Cote = { via?: string; model?: string; effort?: string; note?: string };
export type CliEntry = {
  cli: string; nom: string; provider?: string; statut?: string; raison?: string; requires?: string; note?: string;
  /** La CLI de ses ouvriers aux lignes 2 et 4, quand Tars ne lit pas encore ses propres reponses. */
  ouvriers?: string;
  lead?: Cote; worker?: Cote; cas: Cas[];
};
export type Matrice = {
  version: number; lisezmoi?: string;
  regles: { modeleEndpoint?: string; abonnement?: string; preuve?: string };
  lignes: { ligne: number; titre: string }[];
  clis: CliEntry[];
};

export const MATRICE_FILE = path.resolve('e2e', 'qa-matrice', 'matrice.json');

export function loadMatrice(file = MATRICE_FILE): Matrice {
  const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Matrice;
  if (!Array.isArray(m.clis) || !Array.isArray(m.lignes)) throw new Error(`${file}: clis ou lignes absent`);
  if (claudeSurEndpoint()) mettreSurEndpoint(m);
  return m;
}

/** claude se joue sur l'endpoint du banc, sans compte ; sinon sur son abonnement. */
export function claudeSurEndpoint(): boolean {
  const via = (process.env.TARS_CLI_MATRIX_CLAUDE_VIA ?? '').trim();
  if (via && via !== 'endpoint' && via !== 'abonnement') throw new Error(`TARS_CLI_MATRIX_CLAUDE_VIA=${via} : endpoint ou abonnement`);
  return via === 'endpoint';
}

/** Le nom du rapport le dit : un vert ne prouve alors ni la connexion par abonnement, ni un modele de Claude. */
function mettreSurEndpoint(m: Matrice): void {
  const claude = m.clis.find((c) => c.cli === 'claude');
  if (!claude) return;
  claude.nom = `${claude.nom}, sur l'endpoint et sans compte`;
  for (const x of [claude.lead, claude.worker, ...claude.cas]) {
    if (!x) continue;
    x.via = 'endpoint';
    x.model = m.regles.modeleEndpoint;
    delete x.effort;
  }
}

export type CliDef = { bin: string; provider: string; env: string; pathKey: string };
export const CLI_DEF: Record<string, CliDef> = {
  claude: { bin: 'claude', provider: 'claude', env: 'TARS_CLI_MATRIX_CLAUDE', pathKey: 'claude' },
  codex: { bin: 'codex', provider: 'codex', env: 'TARS_CLI_MATRIX_CODEX', pathKey: 'codex' },
  'qwen-code': { bin: 'qwen', provider: 'qwen-code', env: 'TARS_CLI_MATRIX_QWEN', pathKey: 'qwencode' },
  opencode: { bin: 'opencode', provider: 'opencode', env: 'TARS_CLI_MATRIX_OPENCODE', pathKey: 'opencode' },
  pi: { bin: 'pi', provider: 'pi', env: 'TARS_CLI_MATRIX_PI', pathKey: 'pi' },
  grok: { bin: 'grok', provider: 'grok', env: 'TARS_CLI_MATRIX_GROK', pathKey: 'grok' },
  kilo: { bin: 'kilo', provider: 'kilo', env: 'TARS_CLI_MATRIX_KILO', pathKey: 'kilo' },
  antigravity: { bin: 'agy', provider: 'antigravity', env: 'TARS_CLI_MATRIX_ANTIGRAVITY', pathKey: 'antigravity' },
};

/**
 * Les CLI qui ne repondent qu'avec le compte de quelqu'un, dont la connexion n'est jamais copiee : le banc travaille dans
 * son dossier meme, donne par cette variable, par un lien dans le bac. `reglages` : ce que le Tars du banc y ecrit, remis
 * comme avant a la fin. `connexion` : ou sont ses jetons, lus en memoire seulement, pour les masquer dans les artefacts.
 */
export const COMPTES: Record<string, { env: string; dossier: string; reglages: string[]; connexion: string[] }> = {
  grok: {
    env: 'TARS_CLI_MATRIX_GROK_HOME', dossier: '.grok', reglages: ['config.toml', 'trusted_folders.toml', 'hooks/tars.json'],
    connexion: ['auth.json', 'auth-xai-subscription-token.json', 'mcp_credentials.json', 'unified-install-secret'],
  },
  antigravity: {
    env: 'TARS_CLI_MATRIX_ANTIGRAVITY_HOME', dossier: '.gemini', reglages: ['config/mcp_config.json', 'config/hooks.json', 'antigravity-cli/settings.json'],
    connexion: ['antigravity-cli/antigravity-oauth-token-unified', 'antigravity-unified-session', 'oauth_creds.json'],
  },
};

/** Pourquoi le compte de cette CLI n'est pas utilisable ici, ou vide. */
export function compteAbsent(cli: string): string {
  const compte = COMPTES[cli];
  if (!compte) return '';
  const dossier = (process.env[compte.env] ?? '').trim();
  return dossier && path.isAbsolute(dossier) && fs.existsSync(dossier) ? '' : `compte de ${cli} non donne au banc (${compte.env}) : sa connexion n'est jamais copiee`;
}

/** Un compte est prete au banc : rien de ce que montrent ses terminaux n'est garde. */
export const comptePrete = (): boolean => Object.keys(COMPTES).some((cli) => !compteAbsent(cli));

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

/** Un cas que la matrice interdit de jouer a l etape 1b : jamais vert, toujours pas joue avec sa raison. */
export const neverGreen = (cas: Cas, cli: CliEntry): boolean =>
  cas.ligne === 15 || cas.provider === 'missing' || cli.provider === 'missing' || !!compteAbsent(cli.cli) || !sessionsLues(cli.cli);

/** Ce que matrice.json dit d'un cas, sans rien jouer : jamais vert. */
export function classify(cas: Cas, cli: CliEntry, outillees: ReadonlySet<number> = new Set([1])): Classification {
  if (cas.ligne === 15) return { etat: 'pas joue', raison: cas.raison ?? 'modele local a installer sur la VM' };
  if (cas.provider === 'missing' || cli.provider === 'missing') return { etat: 'pas joue', raison: cas.raison ?? cli.raison ?? 'fournisseur absent' };
  const sansCompte = compteAbsent(cli.cli);
  if (sansCompte) return { etat: 'pas joue', raison: sansCompte };
  if (cas.statut !== 'a jouer') return { etat: 'pas joue', raison: cas.raison ?? 'statut pas joue dans matrice.json' };
  if (!outillees.has(cas.ligne)) return { etat: 'pas joue', raison: 'ligne non outillee (aucun module dans e2e/qa-matrice/lignes)' };
  // Sans ses sessions, rien ne prouve qu'une reponse est revenue : ni vert, ni rouge.
  if (!sessionsLues(cli.cli)) return { etat: 'pas joue', raison: `sessions de ${cli.cli} non lues par le banc (e2e/qa-matrice/sessions.ts)` };
  return { etat: 'a jouer', raison: '' };
}

/** Les secrets appris dans le bac, en plus de ceux des variables. */
const appris = new Set<string>();
const SENSIBLE = /key|token|secret|password|credential|^env$/i;
/** `envKey` nomme une variable ; `key`, seul, est le plus souvent un identifiant. */
const PAS_SENSIBLE = new Set(['key', 'envKey']);
const LONGUEUR_MIN = 8;

const apprendre = (v: unknown, sensible: boolean): void => {
  if (typeof v === 'string') { if (sensible && v.trim().length >= LONGUEUR_MIN) appris.add(v.trim()); return; }
  if (Array.isArray(v)) { for (const x of v) apprendre(x, sensible); return; }
  if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) apprendre(x, sensible ? !PAS_SENSIBLE.has(k) : SENSIBLE.test(k) && !PAS_SENSIBLE.has(k));
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Une valeur de connexion qui a l'air d'un jeton, par son nom ou par elle-meme : ni adresse, ni courriel, ni date, ni identifiant. */
const estJeton = (v: string, cle: string): boolean => v.length >= 16 && !/\s|:\/\/|@/.test(v) && !/^\d{4}-\d\d-\d\dT/.test(v)
  && (SENSIBLE.test(cle) || (v.length >= 20 && !UUID.test(v) && /\d/.test(v) && /[a-z]/i.test(v)));

/** Les jetons d'un fichier de connexion : du JSON, le meme en base64 (celui du trousseau de Go), ou un jeton seul. */
const apprendreConnexion = (texte: string): void => {
  const visiter = (v: unknown, cle: string): void => {
    if (typeof v === 'string') { if (estJeton(v.trim(), cle)) appris.add(v.trim()); return; }
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) visiter(x, Array.isArray(v) ? cle : k);
  };
  try { visiter(JSON.parse(texte), ''); return; } catch { /* pas du JSON */ }
  for (const mot of texte.split(/\s+/)) {
    const nu = mot.replace(/^go-keyring-base64:/, '');
    visiter(nu, 'token');
    try { visiter(JSON.parse(Buffer.from(nu, 'base64').toString('utf8')), ''); } catch { /* pas du base64 */ }
  }
};

/** Apprend les secrets du bac : les connexions que les CLI y ont, et tout ce que Tars garde pour lui. A relire en fin de run : un jeton se rafraichit. */
export function apprendreSecrets(home: string): void {
  const priv = path.join(home, '.tars-private');
  const fichiers = [['.codex', 'auth.json'], ['.qwen', 'settings.json'], ['.qwen', 'oauth_creds.json'], ['.claude', '.credentials.json']].map((f) => path.join(home, ...f));
  if (fs.existsSync(priv)) fichiers.push(...fs.readdirSync(priv, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(priv, e.name)));
  for (const f of fichiers) {
    let texte: string;
    try { texte = fs.readFileSync(f, 'utf8'); } catch { continue; /* une CLI sans connexion */ }
    let json: unknown;
    // Un jeton seul dans son fichier, ou du JSON.
    try { json = JSON.parse(texte); } catch { if (path.dirname(f) === priv && !texte.trim().includes('\n')) apprendre(texte, true); continue; }
    apprendre(json, path.basename(f) === 'settings-secrets.json');
  }
  for (const [cli, compte] of Object.entries(COMPTES)) {
    if (compteAbsent(cli)) continue;
    for (const nom of compte.connexion) {
      try { apprendreConnexion(fs.readFileSync(path.join(lue(compte.env), nom), 'utf8')); } catch { /* ce compte ne l'a pas */ }
    }
  }
}

/** Les jetons que leur forme trahit, meme jamais appris : ceux de Google, un jeton signe, une cle de xAI. */
const FORMES = /\bya29\.[\w-]{20,}|\b1\/\/[\w-]{20,}|\bxai-[\w-]{20,}|\beyJ[\w-]{15,}\.[\w-]{15,}(?:\.[\w-]{10,})?/g;

/** Retire d'un texte toute valeur de secret connue : celles des variables et celles du bac. L'endpoint en est : un artefact se joint a une PR. */
export function redactSecrets(text: string): string {
  const names = [
    'TARS_CLI_MATRIX_ENDPOINT_KEY', 'TARS_CLI_MATRIX_ENDPOINT_URL', 'TARS_CLI_MATRIX_ENDPOINT_ID', 'TARS_CLI_MATRIX_CLAUDE_TOKEN', 'TARS_TESTS_KEY_1', 'TARS_TESTS_KEY_2', 'TARS_TESTS_KEY_3', 'CLAUDE_CODE_OAUTH_TOKEN',
  ];
  const valeurs = [...names.map((n) => (process.env[n] ?? '').trim()), ...appris].filter((v) => v.length >= LONGUEUR_MIN);
  // La plus longue d'abord : une valeur peut en contenir une autre.
  return valeurs.sort((a, b) => b.length - a.length).reduce((out, v) => out.split(v).join('<secret>'), text).replace(FORMES, '<secret>');
}

/** La meme chose dans toute une valeur : chaque texte et chaque cle, a toute profondeur. */
export function masquer<T>(v: T): T {
  if (typeof v === 'string') return redactSecrets(v) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => masquer(x)) as unknown as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactSecrets(k), masquer(x)])) as unknown as T;
  return v;
}

/** Le port du Tars installe. L'application prend le sien et les deux suivants (ses relais) : deux de chaque cote. */
const PORT_INSTALLE = 31415;

/** Le port de l'API du bac, ou une erreur : jamais ceux du Tars installe. */
export function portDuBanc(demande: string, defaut: string): string {
  const port = demande.trim() || defaut;
  const n = /^\d+$/.test(port) ? Number(port) : NaN;
  if (!(n >= 1024 && n <= 65_533)) throw new Error(`TARS_CLI_MATRIX_API_PORT=${port} n est pas un port libre pour le banc (1024 a 65533)`);
  if (Math.abs(n - PORT_INSTALLE) <= 2) throw new Error(`TARS_CLI_MATRIX_API_PORT=${port} est a moins de trois ports du Tars installe (${PORT_INSTALLE}) : le banc en prend trois`);
  return port;
}

const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];

export const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\s+/g, ' ');

export type AgentSpec = { id: string; name: string; role: Role; provider: string; cliPath: string; project: string; model?: string; effort?: string; endpointId?: string;
  /** Demarre et arrete par sa ligne, pas avec le bac : les couples de la ligne 1 ne tournent pas tous a la fois. */
  differe?: boolean;
};
/** Un couple de la ligne 1. `raison` dit pourquoi il ne se joue pas ; vide, il se joue. `ecarte` : la matrice l'ecarte, pas cette machine. */
export type Couple = { chef: AgentSpec; ouvrier: AgentSpec; cliChef: string; cliOuvrier: string; raison: string; ecarte: boolean;
  /** Le defaut connu que ce couple montre. */
  defaut?: string;
};
export type CaseResult = { cas: Cas; etat: 'a jouer' | Etat; raison: string; detail?: string };
export type CliPlan = {
  entry: CliEntry; def: CliDef; bin: string; project: string; playable: boolean; endpointUrl: string;
  cases: CaseResult[]; lead: AgentSpec; worker: AgentSpec;
  /** Le modele des ouvriers des lignes 2 et 4 : le chef lui-meme, ou un agent de `entry.ouvriers`. */
  ouvriers: AgentSpec;
  /** Les couples de la ligne 1 : cette CLI avec elle-meme, puis avec chaque autre, comme chef et comme ouvrier. */
  couples: Couple[];
};

const defDe = (cli: string): CliDef => CLI_DEF[cli] ?? { bin: cli, provider: cli, env: `TARS_CLI_MATRIX_${cli.toUpperCase()}`, pathKey: cli };
const lue = (nom: string) => (process.env[nom] ?? '').trim();

/** L'endpoint du banc, donne par ces trois variables et par rien d'autre : le depot est public. */
const VARIABLES_ENDPOINT = ['TARS_CLI_MATRIX_ENDPOINT_URL', 'TARS_CLI_MATRIX_ENDPOINT_ID', 'TARS_CLI_MATRIX_ENDPOINT_KEY'];

/** Ce qui manque a cette machine pour qu'une CLI reponde, ou vide. */
export function manqueA(entry: CliEntry, vias: (string | undefined)[]): string {
  const def = defDe(entry.cli);
  if (!resolveBin(entry.cli)) return `binaire ${def.bin} absent (${def.env} ou PATH)`;
  const absentes = vias.includes('endpoint') ? VARIABLES_ENDPOINT.filter((v) => !lue(v)) : [];
  if (absentes.length) return `endpoint non donne au banc (${absentes.join(', ')})`;
  if (entry.cli === 'claude' && vias.some((v) => v !== 'endpoint') && !lue('TARS_CLI_MATRIX_CLAUDE_TOKEN')) return 'connexion de claude absente (TARS_CLI_MATRIX_CLAUDE_TOKEN)';
  return '';
}

const coteDe = (entry: CliEntry, role: Role) => ({ ...entry[role], ...entry.cas.find((x) => x.role === role) });

/** L'agent d'une CLI dans un role, avec le modele et la connexion que la matrice lui donne. */
export function agentDe(entry: CliEntry, role: Role, a: { id: string; name: string; project: string; differe?: boolean }): AgentSpec {
  const { via, model, effort } = coteDe(entry, role);
  const endpointId = via === 'endpoint' ? lue('TARS_CLI_MATRIX_ENDPOINT_ID') : '';
  return {
    ...a, role, provider: defDe(entry.cli).provider, cliPath: resolveBin(entry.cli),
    ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(endpointId ? { endpointId } : {}),
  };
}

/** Les couples de la ligne 1. Un chef d'une autre CLI a son propre projet : un chef ne delegue qu'aux agents du sien. */
function couplesDe(entry: CliEntry, matrice: Matrice, home: string, lead: AgentSpec, worker: AgentSpec): Couple[] {
  const x = entry.cli;
  const ecart = (cli: CliEntry, role: Role) => cli.cas.filter((c) => c.ligne === 1 && c.role === role).map((c) => classify(c, cli).raison).find(Boolean) ?? '';
  const defautDe = (cli: CliEntry) => cli.cas.find((c) => c.ligne === 1 && c.role === 'worker')?.defaut ?? '';
  const soi = ecart(entry, 'worker');
  const mien = defautDe(entry);
  const out: Couple[] = [{ chef: lead, ouvrier: worker, cliChef: x, cliOuvrier: x, raison: soi, ecarte: !!soi, ...(mien ? { defaut: mien } : {}) }];
  for (const autre of matrice.clis) {
    const y = autre.cli;
    if (y === x) continue;
    const manque = manqueA(autre, [coteDe(autre, 'lead').via, coteDe(autre, 'worker').via]);
    const chezLui = ecart(autre, 'worker') || defautDe(autre);
    const deLui = ecart(autre, 'lead') || soi || mien;
    const project = path.join(home, 'projects', `${x}-l1-${y}`);
    out.push({
      chef: lead, cliChef: x, cliOuvrier: y, raison: chezLui || manque, ecarte: !!chezLui,
      ouvrier: agentDe(autre, 'worker', { id: `mx-${x}-l1-${y}-ouvrier`, name: `${x} l1 ${y} ouvrier`, project: lead.project, differe: true }),
    }, {
      chef: agentDe(autre, 'lead', { id: `mx-${x}-l1-${y}-chef`, name: `${x} l1 ${y} chef`, project, differe: true }),
      ouvrier: agentDe(entry, 'worker', { id: `mx-${x}-l1-${y}-face`, name: `${x} l1 face a ${y}`, project, differe: true }),
      cliChef: y, cliOuvrier: x, raison: deLui || manque, ecarte: !!deLui,
    });
  }
  return out;
}

export function planCli(entry: CliEntry, matrice: Matrice, home: string, outillees?: ReadonlySet<number>): CliPlan {
  const def = defDe(entry.cli);
  const project = path.join(home, 'projects', entry.cli);
  const cases: CaseResult[] = entry.cas.map((cas) => { const k = classify(cas, entry, outillees); return { cas, etat: k.etat, raison: k.raison }; });
  const aJouer = cases.filter((c) => c.etat === 'a jouer');
  const second = entry.ouvriers ? matrice.clis.find((c) => c.cli === entry.ouvriers) : undefined;
  if (entry.ouvriers && !second) throw new Error(`ouvriers: ${entry.ouvriers} n est pas une CLI de la matrice`);
  const manque = aJouer.length ? manqueA(entry, aJouer.map((c) => c.cas.via)) || (second ? manqueA(second, [coteDe(second, 'worker').via]) : '') : '';
  if (manque) for (const c of aJouer) { c.etat = 'pas joue'; c.raison = manque; }
  const endpointUrl = lue('TARS_CLI_MATRIX_ENDPOINT_URL');
  const spec = (role: Role) => agentDe(entry, role, { id: `mx-${entry.cli}-${role}`, name: `${entry.cli} ${role}`, project });
  const lead = spec('lead');
  const worker = spec('worker');
  return {
    entry, def, bin: resolveBin(entry.cli), project, playable: aJouer.length > 0 && !manque, endpointUrl, cases, lead, worker,
    ouvriers: second ? agentDe(second, 'worker', { id: '', name: '', project }) : lead,
    couples: couplesDe(entry, matrice, home, lead, worker),
  };
}

export type Seeded = {
  /** Les reglages des dossiers de COMPTES, tels qu'avant le run ; `avant` absent : le fichier n'y etait pas. */
  reglages: { fichier: string; avant?: Buffer }[];
};

export type SeedOptions = {
  newInterface?: boolean;
  /** Agents en plus de plan.lead et plan.worker ; un id egal remplace cet agent. */
  agents?: AgentSpec[];
  /** Dossiers de projets en plus de plan.project. */
  projets?: string[];
  /** Fichiers a ecrire dans le bac avant l'ouverture, chemin absolu vers contenu. */
  fichiers?: Record<string, string>;
};

/** Le bac d'une CLI : ses agents, ses clis, son endpoint approuve et ses cles privees. Aucune connexion de qui le lance n'y est copiee. */
export function seedSandbox(home: string, plan: CliPlan, opts: SeedOptions = {}): Seeded {
  const dir = path.join(home, '.tars');
  const priv = path.join(home, '.tars-private');
  const project = plan.project;
  const projets = [...new Set([project, ...(opts.projets ?? [])])];
  for (const d of [...projets, dir, priv, path.join(home, '.claude'), path.join(home, '.codex'), path.join(home, '.qwen')]) fs.mkdirSync(d, { recursive: true });
  for (const [file, contenu] of Object.entries(opts.fichiers ?? {})) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contenu); }
  fs.chmodSync(priv, 0o700);
  const trusted = { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
  const trustedProjects = Object.fromEntries(projets.flatMap((p) => [[p, trusted], [fs.realpathSync(p), trusted]]));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', projects: trustedProjects }, null, 2), { mode: 0o600 });
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark', skipDangerousModePermissionPrompt: true }, null, 2));
  const specs = new Map<string, AgentSpec>();
  for (const a of [plan.lead, plan.worker, ...(opts.agents ?? [])]) specs.set(a.id, a);
  const reglages: Seeded['reglages'] = [];
  for (const [cli, compte] of Object.entries(COMPTES)) {
    if (![...specs.values()].some((a) => a.provider === defDe(cli).provider) || compteAbsent(cli)) continue;
    const dossier = lue(compte.env);
    fs.symlinkSync(dossier, path.join(home, compte.dossier), 'dir');
    for (const nom of compte.reglages) {
      const fichier = path.join(dossier, nom);
      reglages.push({ fichier, ...(fs.existsSync(fichier) ? { avant: fs.readFileSync(fichier) } : {}) });
    }
  }
  const surEndpoint = [...specs.values()].filter((a) => a.endpointId);
  const endpointId = surEndpoint[0]?.endpointId;
  const endpointKey = (process.env.TARS_CLI_MATRIX_ENDPOINT_KEY ?? '').trim();
  if (endpointId && endpointKey) {
    fs.writeFileSync(path.join(priv, 'settings-secrets.json'), `${JSON.stringify({ endpointKeys: { [endpointId]: endpointKey } }, null, 2)}\n`, { mode: 0o600 });
  }
  const endpoint = endpointId ? [{
    id: endpointId, name: 'Matrice', baseUrl: plan.endpointUrl, models: uniq(surEndpoint.map((a) => a.model ?? '')),
    approved: true, approvedBaseUrl: plan.endpointUrl, extraHeaders: {}, approvedExtraHeaders: {}, holdMaxSeconds: 120,
  }] : [];
  const cleDe = (provider: string) => Object.values(CLI_DEF).find((d) => d.provider === provider)?.pathKey ?? provider;
  const chemins = Object.fromEntries([...specs.values()].filter((a) => a.cliPath).map((a) => [cleDe(a.provider), a.cliPath]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface: opts.newInterface === true,
    cliPaths: { ...chemins, additionalPaths: uniq(Object.values(chemins).map((c) => path.dirname(c))) },
    codexEnabled: true, qwenEnabled: true, ...(endpoint.length ? { inferenceEndpoints: endpoint } : {}),
  }, null, 2));
  const agents = [...specs.values()].map((a) => ({
    id: a.id, name: a.name, character: 'robot', provider: a.provider, status: 'idle', role: a.role === 'lead' ? 'orchestrator' : 'worker',
    orchestratorMode: a.role === 'lead', projectPath: a.project, skills: [], permissionMode: 'bypass', cliPath: a.cliPath,
    ...(a.model ? { model: a.model } : {}), ...(a.effort ? { effort: a.effort } : {}), ...(a.endpointId ? { endpointId: a.endpointId } : {}),
    createdAt: '2026-12-20T08:00:00.000Z', lastActivity: '2026-12-20T08:00:00.000Z',
  }));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ version: 3, savedAt: new Date().toISOString(), agents }, null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(projets));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  return { reglages };
}

/** Remet les reglages des dossiers de COMPTES comme avant le run, une fois l'application fermee. */
export function rendreComptes(seeded: Seeded): void {
  for (const { fichier, avant } of seeded.reglages) {
    if (!avant) { fs.rmSync(fichier, { force: true }); continue; }
    if (fs.existsSync(fichier) && fs.readFileSync(fichier).equals(avant)) continue;
    const tmp = `${fichier}.tars-e2e-${process.pid}`;
    fs.writeFileSync(tmp, avant, { mode: fs.statSync(fichier, { throwIfNoEntry: false })?.mode ?? 0o600 });
    fs.renameSync(tmp, fichier);
  }
}

export type CaseState = { id: string; role: Role; etat: Etat; raison: string; detail?: string };
export type LineState = { ligne: number; titre: string; etat: Etat; raison: string; modeleRepondu: string; cas: CaseState[] };
/** L'issue d'un couple de la ligne 1, par le nom des deux CLI. */
export type CoupleState = { chef: string; ouvrier: string; etat: Etat; raison: string };
export type CliReport = { cli: string; nom: string; etat: Etat; raison: string; lignes: LineState[]; couples?: CoupleState[] };
export type Update = { etat: Etat; raison?: string; detail?: string };

/** Le tableau d'une CLI : une ligne par ligne de la matrice, vert, rouge, illisible ou pas joue avec sa raison. */
export function buildReport(plan: CliPlan, matrice: Matrice, updates: Record<string, Update> = {}, modeles: Record<number, string> = {}): CliReport {
  const byLine = new Map<number, CaseState[]>();
  for (const c of plan.cases) {
    const u = updates[c.cas.id];
    const etat: Etat = u?.etat ?? (c.etat === 'a jouer' ? 'pas joue' : c.etat);
    const raison = (u?.raison ?? c.raison ?? (etat === 'pas joue' ? 'non joue' : '')).trim();
    const detail = u?.detail ? redactSecrets(plain(u.detail)).slice(0, 400) : undefined;
    const cs: CaseState = { id: c.cas.id, role: c.cas.role, etat, raison, ...(detail ? { detail } : {}) };
    const list = byLine.get(c.cas.ligne) ?? [];
    list.push(cs);
    byLine.set(c.cas.ligne, list);
  }
  const lignes: LineState[] = matrice.lignes.map(({ ligne, titre }) => {
    const cas = byLine.get(ligne) ?? [];
    const modeleRepondu = modeles[ligne] ?? '';
    const etat: Etat = (['rouge', 'illisible'] as const).find((e) => cas.some((c) => c.etat === e))
      ?? (cas.length > 0 && cas.every((c) => c.etat === 'vert') ? 'vert' : 'pas joue');
    return { ligne, titre, etat, raison: uniq(cas.filter((c) => c.etat === etat).map((c) => c.raison)).join(' ; '), modeleRepondu, cas };
  });
  const etat: Etat = (['rouge', 'illisible', 'vert'] as const).find((e) => lignes.some((l) => l.etat === e)) ?? 'pas joue';
  const raison = etat === 'pas joue' ? (uniq(lignes.map((l) => l.raison))[0] ?? '') : '';
  return { cli: plan.entry.cli, nom: plan.entry.nom, etat, raison, lignes };
}

/** Pourquoi ce run ne passe pas, ou vide : une ligne rouge ou illisible, ou rien de joue. A lire une fois les artefacts ecrits. */
export function echecDuRun(r: CliReport): string {
  const fautes = r.lignes.filter((l) => l.etat === 'rouge' || l.etat === 'illisible');
  if (fautes.length) return `${r.cli} : ${fautes.map((l) => `L${l.ligne} ${l.etat} (${l.raison})`).join(' ; ')}`;
  if (!r.lignes.some((l) => l.etat === 'vert')) return `${r.cli} : rien n'a ete joue (${r.raison || 'sans raison'})`;
  return '';
}

const compte = (reports: CliReport[]): string => (['vert', 'rouge', 'illisible', 'pas joue'] as const)
  .map((e) => `${reports.flatMap((r) => r.lignes).filter((l) => l.etat === e).length} ${e}`).join(', ');

/**
 * Les CLI que ce run ne verifie pas, et pourquoi : celles de ses rapports et de ses couples, et `clis`, toutes celles
 * qu'on attendait. `sinon` : la raison d'une CLI attendue dont rien ne parle.
 */
function nonVerifiees(reports: CliReport[], clis: string[], sinon: string): string[] {
  const couples = reports.flatMap((r) => r.couples ?? []);
  return uniq([...reports.map((r) => r.cli), ...couples.flatMap((k) => [k.chef, k.ouvrier]), ...clis]).flatMap((cli) => {
    const r = reports.find((x) => x.cli === cli);
    if (r && r.etat !== 'pas joue') return [];
    const couple = couples.find((k) => k.etat === 'pas joue' && (k.chef === cli || k.ouvrier === cli));
    const raison = r?.raison || couple?.raison || (r ? 'sans raison' : clis.includes(cli) ? sinon : '');
    return raison ? [`${cli} (${raison})`] : [];
  });
}

/** Le resume texte court : ce qui n'est pas verifie, le total, puis une ligne par CLI et les plages de lignes de meme etat. */
export function renderSummary(reports: CliReport[], clis: string[] = [], sinon = ''): string {
  const jouees = reports.filter((r) => r.etat !== 'pas joue').length;
  const out = [
    `NON VÉRIFIÉ : ${nonVerifiees(reports, clis, sinon).join(' ; ') || 'aucune CLI'}`,
    `matrice 2.1.1, total : ${jouees} CLI jouee(s) sur ${uniq([...reports.map((r) => r.cli), ...clis]).length}, ${compte(reports)}`,
  ];
  for (const r of reports) {
    out.push(`${r.cli} (${r.nom}) : ${compte([r])}`);
    for (let i = 0; i < r.lignes.length;) {
      let j = i;
      while (j + 1 < r.lignes.length && r.lignes[j + 1].etat === r.lignes[i].etat && r.lignes[j + 1].raison === r.lignes[i].raison) j++;
      const a = r.lignes[i].ligne, b = r.lignes[j].ligne;
      const label = a === b ? `L${a} ${r.lignes[i].titre}` : `L${a} a L${b}`;
      out.push(`  ${label} : ${r.lignes[i].etat}${r.lignes[i].raison ? ` (${r.lignes[i].raison})` : ''}`);
      i = j + 1;
    }
    for (const k of r.couples ?? []) out.push(`  couple ${k.chef} -> ${k.ouvrier} : ${k.etat}${k.raison ? ` (${k.raison})` : ''}`);
  }
  return `${out.join('\n')}\n`;
}

/**
 * Le total du run entier, `summary.txt` a la racine de son dossier : relu a chaque CLI dans le matrix.json de chacune,
 * car un test qui echoue relance le processus et sa memoire avec lui.
 */
export function ecrireTotal(racine: string, clis: string[], filtre: string): void {
  const reports = fs.readdirSync(racine, { withFileTypes: true }).filter((e) => e.isDirectory())
    .map((e) => path.join(racine, e.name, 'matrix.json')).filter((f) => fs.existsSync(f))
    .flatMap((f) => JSON.parse(fs.readFileSync(f, 'utf8')) as CliReport[]);
  const sinon = filtre ? `non demandee, TARS_CLI_MATRIX_CLI=${filtre}` : 'pas de rapport dans ce run';
  fs.writeFileSync(path.join(racine, 'summary.txt'), redactSecrets(renderSummary(reports, clis, sinon)));
}

/** Garde tous les fichiers de session du bac et agents.json, secrets masques, ceux que le banc n'a pas su lire compris. */
export function copierSessions(home: string, out: string): void {
  fs.mkdirSync(out, { recursive: true });
  const copier = (de: string, vers: string) => fs.writeFileSync(path.join(out, vers), redactSecrets(fs.readFileSync(de, 'utf8')));
  const agentsJson = path.join(home, '.tars', 'agents.json');
  if (fs.existsSync(agentsJson)) copier(agentsJson, 'agents.json');
  const { sessions, par, anomalies } = lireBac(home);
  const agentDe = new Map([...par].flatMap(([agent, siennes]) => siennes.map((x) => [x, agent] as const)));
  // Un fichier par session ; quand il n'en dit pas tout ou en dit plusieurs (une base SQLite), les lignes de chacune.
  const sources: { fichier: string; cli: string; s?: Session }[] = [
    ...fichiersDeSession(home).map(({ fichier, cli }) => ({ fichier, cli, s: sessions.find((x) => x.fichier === fichier) })).filter(({ s }) => s?.brut === undefined),
    ...sessions.filter((s) => s.brut !== undefined).map((s) => ({ fichier: s.fichier, cli: s.cli, s })),
  ];
  const index = sources.map(({ fichier, cli, s }, i) => {
    const agent = (s && agentDe.get(s)) ?? null;
    const source = path.relative(home, fichier);
    const copie = `session-${i + 1}-${agent ?? 'sans-agent'}.jsonl`.replace(/[^a-zA-Z0-9._-]/g, '_');
    if (s?.brut === undefined) copier(fichier, copie);
    else fs.writeFileSync(path.join(out, copie), redactSecrets(s.brut));
    return {
      fichier: copie, source, session: s?.id ?? '', cli, agent,
      anomalies: anomalies.filter((a) => a.fichier === source && (s?.brut === undefined || !a.agent || a.agent === agent)).map((a) => a.cause),
    };
  });
  fs.writeFileSync(path.join(out, 'sessions.json'), JSON.stringify(index, null, 2));
}

/** Le tableau lisible : un tableau par CLI et par ligne. */
export function renderMarkdown(reports: CliReport[], meta: { date?: string } = {}): string {
  const out = ['# Matrice 2.1.1, banc live', '', `Cas lus dans e2e/qa-matrice/matrice.json.${meta.date ? ` Run du ${meta.date}.` : ''}`, ''];
  for (const r of reports) {
    out.push(`## ${r.cli} (${r.nom})`, '', `${compte([r])}.`, '', '| Ligne | Titre | Etat | Modele repondu | Raison |', '|---|---|---|---|---|');
    for (const l of r.lignes) out.push(`| ${l.ligne} | ${l.titre.replace(/\|/g, '\\|')} | ${l.etat} | ${(l.modeleRepondu || 'non prouve').replace(/\|/g, '\\|')} | ${l.raison.replace(/\|/g, '\\|').replace(/\s+/g, ' ')} |`);
    out.push('');
    if (r.couples?.length) {
      out.push('Les couples de la ligne 1 :', '', '| Chef | Ouvrier | Etat | Raison |', '|---|---|---|---|');
      for (const k of r.couples) out.push(`| ${k.chef} | ${k.ouvrier} | ${k.etat} | ${k.raison.replace(/\|/g, '\\|').replace(/\s+/g, ' ')} |`);
      out.push('');
    }
  }
  return out.join('\n');
}
