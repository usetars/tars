/**
 * Aucun essai sur un vrai compte ne laisse un jeton derriere lui : la regle, une seule fois, pour les huit programmes de la
 * matrice et pour tout essai reel (./essais-reels.mjs dit lesquels). Trois temps :
 *  - apprendre, en memoire seulement, les valeurs a ne jamais garder : `PROGRAMMES` dit ou chaque programme range sa connexion,
 *    relue tout au long de l'essai parce qu'un jeton se renouvelle ;
 *  - les masquer dans ce que le banc ecrit ;
 *  - relire tout ce que l'essai garde. Un fichier qui porte une de ces valeurs, ou la forme d'un jeton, est efface et l'essai
 *    refuse. Seul le nom du fichier est dit.
 *
 * Un essai reel ne garde que du texte : une image, une video, une trace, une archive ou une base ne se relit pas, donc ne se
 * garde pas. Les facons de rater, et l'essai de chacune : __tests__/e2e-matrice-rien-de-garde.test.ts.
 *
 * Ce module ne sait pas voir : un jeton de moins de 8 caracteres, un bout de moins de 24 caracteres d'un jeton appris, et un
 * jeton que personne ne lui a appris, quand sa forme n'est pas dans FORMES ou que la coupure tombe dans ses premieres lettres. Ni,
 * dans une variable dont le nom ne dit rien, un secret sans vingt caracteres de suite qui melent chiffres et lettres.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Ou chaque programme garde ce qui ouvre un compte, depuis le dossier personnel. `connexion` : des fichiers de connexion, dont
 * toute valeur qui a l'air d'un jeton est apprise. `reglages` : ce qui n'y est secret que par son nom. `compte` : le dossier
 * de quelqu'un, prete au banc par cette variable et jamais copie.
 * @type {Record<string, { connexion: string[], reglages: string[], compte?: { env: string, dossier: string } }>}
 */
export const PROGRAMMES = {
  claude: { connexion: ['.claude/.credentials.json'], reglages: ['.claude.json', '.claude/settings.json'] },
  codex: { connexion: ['.codex/auth.json', '.codex/.credentials.json'], reglages: ['.codex/config.toml'] },
  'qwen-code': { connexion: ['.qwen/oauth_creds.json', '.qwen/mcp-oauth-tokens.json'], reglages: ['.qwen/settings.json', '.qwen/.env'] },
  opencode: { connexion: ['.local/share/opencode/auth.json', '.local/share/opencode/mcp-auth.json'], reglages: ['.config/opencode/opencode.json', '.config/opencode/opencode.jsonc'] },
  kilo: { connexion: ['.local/share/kilo/auth.json', '.local/share/kilo/mcp-auth.json'], reglages: ['.config/kilo/kilo.json', '.config/kilo/kilo.jsonc', '.config/kilo/opencode.json'] },
  pi: { connexion: ['.pi/agent/auth.json'], reglages: ['.pi/agent/models.json', '.pi/agent/settings.json', '.pi/agent/mcp.json'] },
  grok: {
    connexion: ['.grok/auth.json', '.grok/auth-xai-subscription-token.json', '.grok/mcp_credentials.json', '.grok/unified-install-secret'],
    reglages: ['.grok/config.toml'], compte: { env: 'TARS_CLI_MATRIX_GROK_HOME', dossier: '.grok' },
  },
  antigravity: {
    connexion: ['.gemini/antigravity-cli/antigravity-oauth-token-unified', '.gemini/antigravity-unified-session', '.gemini/oauth_creds.json'],
    reglages: ['.gemini/config/mcp_config.json', '.gemini/antigravity-cli/settings.json'], compte: { env: 'TARS_CLI_MATRIX_ANTIGRAVITY_HOME', dossier: '.gemini' },
  },
};

/** @param {string} cli */
export function programmeDe(cli) {
  const p = PROGRAMMES[cli];
  if (!p) throw new Error(`${cli} n'est pas dans PROGRAMMES (e2e/qa-matrice/rien-de-garde.mjs) : sans savoir ou est sa connexion, il ne se joue pas`);
  return p;
}

// ---- Apprendre

const LONGUEUR_MIN = 8;
/** Un seul ensemble par processus, meme si deux chargeurs de modules lisent ce fichier. @type {{ valeurs: Set<string>, nonLus: Set<string> }} */
const appris = (/** @type {any} */ (globalThis))[Symbol.for('tars.matrice.appris')] ??= { valeurs: new Set(), nonLus: new Set() };

const SENSIBLE = /key|token(?!i[sz]er)|secret|password|credential/i;
/** `envKey` nomme une variable ; `key`, seul, est le plus souvent un identifiant. */
const PAS_SENSIBLE = new Set(['key', 'envKey']);
const sensible = (/** @type {string} */ cle) => SENSIBLE.test(cle) && !PAS_SENSIBLE.has(cle);
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Une adresse, un courriel, une date, une phrase, un chemin, le nom d'une variable : jamais un jeton, quel que soit son nom. */
const LISIBLE = /\s|:\/\/|@|^\d{4}-\d\d-\d\dT|^(?:~|[A-Za-z]:)[\\/]|^\/(?:tmp|private|var|home|Users|usr|opt|etc|root|mnt|Volumes|workspace)\/|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^\{\w+:|^\$/;
const chiffreEtLettre = (/** @type {string} */ v) => /\d/.test(v) && /[a-z]/i.test(v);

/**
 * @param {unknown} v @param {string} cle Le nom de cette valeur. @param {boolean} herite Un nom au-dessus d'elle est celui d'un secret.
 * @param {boolean} connexion Elle vient d'un fichier de connexion : ce qui a l'air d'un jeton en est un, meme sans son nom.
 */
function visiter(v, cle, herite, connexion) {
  if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (Array.isArray(v)) visiter(x, cle, herite, connexion);
      else visiter(x, k, PAS_SENSIBLE.has(k) ? false : herite || sensible(k), connexion);
    }
    return;
  }
  if (typeof v !== 'string') return;
  const t = v.trim();
  if (t.length < LONGUEUR_MIN || LISIBLE.test(t)) return;
  // Dans des reglages, un mot court et sans chiffre est un choix (`ephemeral`), pas un secret.
  if (herite && (connexion || t.length >= 20 || /\d/.test(t))) appris.valeurs.add(t);
  else if (connexion && ((SENSIBLE.test(cle) && t.length >= 16) || (t.length >= 20 && !UUID.test(t) && chiffreEtLettre(t) && /[A-Za-z0-9]{12}/.test(t)))) appris.valeurs.add(t);
}

/** Les paires d'un texte qui n'est pas du JSON : un JSON a commentaires ou lu pendant son ecriture, un TOML, un `.env`. @param {string} texte */
function pairesDe(texte) {
  /** @type {[string, string][]} */
  const paires = [];
  for (const m of texte.matchAll(/"([^"\\\n]{1,120})"\s*:\s*"((?:[^"\\\n]|\\.)*)"/g)) paires.push([m[1], m[2].replace(/\\(.)/g, '$1')]);
  for (const m of texte.matchAll(/^\s*(?:export\s+)?"?([\w.-]+)"?\s*=\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s"'#[{]+))\s*(?:#.*)?$/gm)) paires.push([m[1], m[2] ?? m[3] ?? m[4]]);
  return paires;
}

/** @param {string} texte @param {boolean} connexion */
function apprendreTexte(texte, connexion) {
  try { visiter(JSON.parse(texte), '', false, connexion); return; } catch { /* pas du JSON entier */ }
  for (const [k, v] of pairesDe(texte)) visiter(v, k, sensible(k), connexion);
  if (!connexion || /^\s*[[{]/.test(texte)) return;
  // Un jeton seul, ou du JSON en base64 : celui du trousseau de Go.
  for (const mot of texte.split(/\s+/)) {
    const nu = mot.replace(/^go-keyring-base64:/, '');
    visiter(nu, 'token', false, true);
    try { visiter(JSON.parse(Buffer.from(nu, 'base64').toString('utf8')), '', false, true); } catch { /* pas du base64 */ }
  }
}

/** Le texte d'un fichier, ou rien s'il n'est pas la ; un fichier qui est la et ne se lit pas est note. @param {string} fichier @param {string} qui */
function texteDe(fichier, qui) {
  try { return fs.readFileSync(fichier, 'utf8'); } catch (err) {
    if (!['ENOENT', 'ENOTDIR'].includes((/** @type {any} */ (err)).code)) appris.nonLus.add(`connexion de ${qui}`);
    return undefined;
  }
}

/**
 * Apprend ce que les programmes et Tars ont sous ce dossier personnel, et dans les comptes pretes. `seulement` : le dossier est celui
 * de quelqu'un, et rien n'y est lu que la connexion de ces programmes.
 * @param {string} [home] @param {string[]} [seulement]
 */
export function apprendreSecrets(home, seulement) {
  for (const [cli, p] of Object.entries(PROGRAMMES)) {
    if (seulement && !seulement.includes(cli)) continue;
    const prete = p.compte && (process.env[p.compte.env] ?? '').trim();
    for (const f of [...p.connexion, ...p.reglages]) {
      const chemins = [...(home ? [path.join(home, f)] : []), ...(prete && p.compte ? [path.join(prete, path.posix.relative(p.compte.dossier, f))] : [])];
      for (const chemin of chemins) {
        const texte = texteDe(chemin, cli);
        if (texte !== undefined) apprendreTexte(texte, p.connexion.includes(f));
      }
    }
  }
  if (!home || seulement) return;
  const prive = path.join(home, '.tars-private');
  for (const nom of fs.existsSync(prive) ? fs.readdirSync(prive) : []) {
    const fichier = path.join(prive, nom);
    if (!fs.statSync(fichier, { throwIfNoEntry: false })?.isFile()) continue;
    const texte = texteDe(fichier, 'Tars');
    if (texte === undefined) continue;
    // Un jeton seul dans son fichier, ou du JSON ; celui des secrets n'a que des secrets.
    let json;
    try { json = JSON.parse(texte); } catch { if (!texte.trim().includes('\n') && texte.trim().length >= LONGUEUR_MIN) appris.valeurs.add(texte.trim()); continue; }
    visiter(json, '', nom === 'settings-secrets.json', nom === 'settings-secrets.json');
  }
}

/**
 * Reapprend jusqu'a ce qu'on l'arrete : un jeton peut se renouveler deux fois dans un essai. Rend de quoi l'arreter.
 * @param {string} home @param {number} [chaqueMs] @param {string[]} [chezLui] Les programmes connectes dans le dossier de qui lance l'essai.
 */
export function surveiller(home, chaqueMs = 500, chezLui) {
  const relever = () => { try { apprendreSecrets(home); if (chezLui) apprendreSecrets(os.userInfo().homedir, chezLui); } catch { /* le bac est en train de changer : au prochain tour */ } };
  relever();
  const minuteur = setInterval(relever, chaqueMs);
  minuteur.unref();
  return () => { clearInterval(minuteur); relever(); };
}

// ---- Masquer

/** Une variable nommee comme un secret en est un ; celles du banc, meme courtes. L'adresse et le nom de l'endpoint se masquent, sans refuser un essai. */
const VARIABLE_SECRETE = /(?:^|_)(?:\w*KEY|\w*TOKEN|SECRET|PASS(?:WORD|WD|PHRASE)?|PAT|CREDENTIALS?|BEARER|JWT|COOKIE)(?:_\d+)?$/i;
const VARIABLE_DU_BANC = /^(?:TARS|E2E)_\w*(?:KEY|TOKEN|SECRET|PASSWORD)(?:_\d+)?$/;
const DISCRETES = ['TARS_CLI_MATRIX_ENDPOINT_URL', 'TARS_CLI_MATRIX_ENDPOINT_ID', 'E2E_REAL_BASE_URL'];

/** Sous un nom qui ne dit rien : un seul mot, dont vingt caracteres de suite melent chiffres et lettres, et ni un identifiant ni un commit. */
const airDUnJeton = (/** @type {string} */ v) => /^[\w.~+/=-]+$/.test(v) && !UUID.test(v) && (v.replace(/(?<![A-Za-z0-9])[0-9a-f]{40}(?![A-Za-z0-9])/g, '').match(/[A-Za-z0-9]{20,}/g) ?? []).some(chiffreEtLettre);

/** Les cles que donne l'environnement, lues a l'instant : [nom, valeur]. */
const variablesSecretes = () => Object.entries(process.env).map(([nom, brut]) => [nom, (brut ?? '').trim()]).filter(([nom, valeur]) => {
  if (VARIABLE_DU_BANC.test(nom)) return valeur.length >= LONGUEUR_MIN;
  if (DISCRETES.includes(nom) || LISIBLE.test(valeur)) return false;
  return VARIABLE_SECRETE.test(nom) ? valeur.length >= 16 || (valeur.length >= LONGUEUR_MIN && chiffreEtLettre(valeur)) : airDUnJeton(valeur);
});

/** Les valeurs connues, celles des variables comprises. */
const secrets = () => [...new Set([...appris.valeurs, ...variablesSecretes().map(([, valeur]) => valeur)])];

/** Ce que leurs emetteurs donnent a leurs jetons : OpenAI et Anthropic et ceux qui les suivent, Codex, xAI, Google, GitHub, un jeton signe. */
const FORMES = /\b(?:sk-|rt[_.])(?=[\w.-]*[A-Za-z0-9]{12})[\w.-]{20,}|\bxai-[\w-]{20,}|\bya29\.[\w-]{20,}|\b1\/\/0[\w-]{19,}|\bAIza[\w-]{30,}|\b(?:gh[opusr]_|github_pat_)\w{30,}|\beyJ[\w-]{15,}\.[\w-]{15,}(?:\.[\w-]{10,})?/g;
const DEBUTS = /\b(?:sk-|rt[_.]|xai-|ya29\.|1\/\/0|AIza|gh[opusr]_|github_pat_|eyJ)/g;
const estForme = (/** @type {string} */ m) => chiffreEtLettre(m.replace(new RegExp(`^${DEBUTS.source}`), ''));
const aUneForme = (/** @type {string} */ texte) => [...texte.matchAll(FORMES)].some((m) => estForme(m[0]));

/** Retire d'un texte toute valeur connue, et ce que sa forme trahit. L'endpoint en est : un artefact se joint a une PR. @param {string} texte */
export function redactSecrets(texte) {
  const valeurs = [...secrets(), ...DISCRETES.map((n) => (process.env[n] ?? '').trim()).filter((v) => v.length >= LONGUEUR_MIN)];
  // La plus longue d'abord : une valeur peut en contenir une autre.
  return valeurs.sort((a, b) => b.length - a.length).reduce((out, v) => out.split(v).join('<secret>'), texte).replace(FORMES, (m) => (estForme(m) ? '<secret>' : m));
}

/** La meme chose dans toute une valeur : chaque texte et chaque cle, a toute profondeur. @template T @param {T} v @returns {T} */
export function masquer(v) {
  if (typeof v === 'string') return /** @type {any} */ (redactSecrets(v));
  if (Array.isArray(v)) return /** @type {any} */ (v.map((x) => masquer(x)));
  if (v && typeof v === 'object') return /** @type {any} */ (Object.fromEntries(Object.entries(v).map(([k, x]) => [redactSecrets(k), masquer(x)])));
  return v;
}

/** Une erreur que Playwright peut ecrire : son message et sa pile, masques, et rien de ce qu'elle portait. @param {unknown} err */
export function erreurMasquee(err) {
  const sue = new Error(redactSecrets(err instanceof Error ? err.message : String(err)));
  if (err instanceof Error) { sue.name = redactSecrets(String(err.name)); sue.stack = redactSecrets(err.stack ?? ''); }
  return sue;
}

// ---- Relire

/** Ce qui reste d'un texte sans rien de ce qu'un ecran, un retour a la ligne ou une ecriture y met. */
const serrer = (/** @type {string} */ s) => s.replace(/[^A-Za-z0-9]+/g, '');
const sansCouleurs = (/** @type {string} */ s) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const sansEchappement = (/** @type {string} */ s) => s.replace(/\\+u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\+[rnt]/g, '\n').replace(/\\+\//g, '/');
const sansPourcent = (/** @type {string} */ s) => s.replace(/%([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
/** Une fin de ligne et le cadre qu'un terminal met autour. */
const COUPURE = /(?<![ \t])(?:[ \t]*[│┃║|])?[ \t]*(?:\r?\n|\r)+(?:[ \t]*[│┃║|])?[ \t]*/g;
const BLOC64 = /[A-Za-z0-9+/_-]{40,}/g;
/** Le debut d'une image, d'une video ou d'une archive. */
const SANS_LECTURE = /^(?:\x89PNG|\xff\xd8\xff|GIF8|RIFF|\x1a\x45\xdf\xa3|\x1f\x8b\x08|PK\x03\x04|%PDF)/;

/** @type {Map<string, string[]>} */
const dejaFaites = new Map();
/** Ce qu'on cherche d'une valeur dans un texte serre : elle, ses bouts de 24 caracteres, et elle en base64 ou en hexadecimal. @param {string} valeur */
function empreintes(valeur) {
  const faites = dejaFaites.get(valeur);
  if (faites) return faites;
  const s = serrer(valeur);
  if (s.length < 12) return [];
  const out = [s];
  // Le debut d'un jeton signe dit comment il l'est : il est le meme pour beaucoup.
  const propre = /^eyJ[\w-]+\./.test(valeur) ? serrer(valeur.slice(valeur.indexOf('.') + 1)) : s;
  if (propre.length >= 36) for (let i = 0; i + 24 <= propre.length; i += 12) out.push(propre.slice(i, i + 24));
  const octets = Buffer.from(valeur);
  for (const avant of [0, 1, 2]) {
    const n = avant + octets.length;
    out.push(serrer(Buffer.concat([Buffer.alloc(avant), octets]).toString('base64').slice(Math.ceil((avant * 8) / 6), Math.floor((n * 8) / 6))));
  }
  out.push(octets.toString('hex'), octets.toString('hex').toUpperCase());
  const longues = out.filter((x) => x.length >= 12);
  dejaFaites.set(valeur, longues);
  return longues;
}

/** Un jeton qui commence dans ce texte et que des fins de ligne coupent : recolle a partir de son debut, jamais avec le mot d'avant. @param {string} texte */
const formeCoupee = (texte) => [...texte.matchAll(DEBUTS)].some(({ index }) => {
  const [premier] = texte.slice(index, index + 4096).replace(COUPURE, '').matchAll(FORMES);
  return premier?.index === 0 && estForme(premier[0]);
});

/** Pourquoi ce texte ne se garde pas, ou vide. @param {string} texte @param {string[]} valeurs */
function fauteDe(texte, valeurs) {
  const lu = sansCouleurs(sansEchappement(texte));
  const lectures = [...new Set([texte, lu, sansPourcent(lu)])];
  if (lectures.some((t) => valeurs.some((v) => t.includes(v)) || aUneForme(t)) || formeCoupee(lu)) return JETON;
  const serres = [...new Set(lectures.map(serrer))];
  if (valeurs.some((v) => empreintes(v).some((e) => serres.some((t) => t.includes(e))))) return JETON;
  for (const [bloc] of `${lu}\n\n${lu.replace(COUPURE, '')}`.matchAll(BLOC64)) {
    const dedans = Buffer.from(bloc, 'base64').toString('latin1');
    if (aUneForme(dedans)) return JETON;
    if (SANS_LECTURE.test(dedans)) return 'porte une image ou une archive en base64 : elle ne se relit pas';
  }
  return '';
}
/** Un texte lu a l'instant, avant de l'ecrire. @param {string} texte */
export const porteUnJeton = (texte) => fauteDe(texte, secrets()) !== '';
const JETON = 'porte un jeton';
const PAS_DU_TEXTE = 'n est pas du texte (image, video, trace, archive, base) : il ne se relit pas';
const TAILLE_MAX = 128 * 1024 * 1024;

/** Le texte de ces octets, UTF-8 ou UTF-16, ou rien. @param {Buffer} octets */
function decoder(octets) {
  const debut = octets.subarray(0, 4096);
  const impairs = debut.filter((_, i) => i % 2 === 1);
  const paires = debut.filter((_, i) => i % 2 === 0);
  const utf16 = (debut[0] === 0xff && debut[1] === 0xfe) || (impairs.length > 3 && impairs.every((o) => o === 0) && paires.every((o) => o !== 0));
  try {
    const texte = new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(octets);
    return texte.includes('\0') ? undefined : texte;
  } catch { return undefined; }
}

const CONNEXIONS = new Set(Object.values(PROGRAMMES).flatMap((p) => p.connexion.map((f) => path.posix.basename(f))));

/** Pourquoi ce fichier ne se garde pas, ou vide. @param {string} fichier @param {fs.Stats} etat @param {string[]} valeurs */
function fauteDuFichier(fichier, etat, valeurs) {
  if (etat.isSymbolicLink()) return 'est un lien';
  if (!etat.isFile()) return 'n est pas un fichier';
  if (CONNEXIONS.has(path.basename(fichier))) return 'est un fichier de connexion';
  if (etat.size > TAILLE_MAX) return 'est trop gros pour etre relu';
  let octets;
  try { octets = fs.readFileSync(fichier); } catch { return 'est illisible'; }
  const texte = decoder(octets);
  return texte === undefined ? PAS_DU_TEXTE : fauteDe(texte, valeurs);
}

/** Efface, en ouvrant ce qui est ferme. Un lien est efface, jamais ce qu'il montre. @param {string} chemin */
function effacer(chemin) {
  const essayer = () => fs.rmSync(chemin, { recursive: true, force: true, maxRetries: 3 });
  try { essayer(); } catch {
    fs.chmodSync(path.dirname(chemin), 0o700);
    if (fs.lstatSync(chemin).isDirectory()) fs.chmodSync(chemin, 0o700);
    essayer();
  }
}

/** @typedef {{ nom: string, pourquoi: string, reste?: boolean }} Refus */

/** Le temoin d'un essai : la des son debut, garde avec les refus. Quand tout a ete relu sans refus, RELU_EN_ENTIER le remplace. */
export const A_RELIRE = 'A-RELIRE.txt';
export const RELU_EN_ENTIER = 'RELU.txt';
/** Leur premiere ligne, que seul ouvrirEssai pose, et seulement dans un dossier neuf ou vide : tout ce qui s'y trouve ensuite vient de l'essai. */
const PREUVE = 'Dossier ouvert par un essai sur un vrai compte : tout ce qu il contient vient de cet essai.';

/** Pourquoi rien ne se lit ni ne s'efface dans ce dossier, ou vide : il porte la preuve qu'un essai l'a ouvert. @param {string} dossier */
export function sansPreuve(dossier) {
  // `resolve` retire la barre finale, qui ferait suivre un lien.
  const etat = fs.lstatSync(path.resolve(dossier), { throwIfNoEntry: false });
  if (!etat) return 'ce dossier n est pas la';
  if (etat.isSymbolicLink()) return 'ce dossier est un lien';
  if (!etat.isDirectory()) return 'ce n est pas un dossier';
  const porte = (/** @type {string} */ f) => !!fs.lstatSync(f, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(f, 'utf8').startsWith(`${PREUVE}\n`);
  return [A_RELIRE, RELU_EN_ENTIER].some((nom) => porte(path.join(dossier, nom))) ? '' : 'aucun essai n a ouvert ce dossier';
}

/** Pourquoi un essai ne s'ouvre pas dans ce dossier, ou vide : il est neuf, vide (la note que Playwright y laisse ne compte pas), ou deja a un essai. @param {string} dossier */
export function nonOuvrable(dossier) {
  const etat = fs.lstatSync(path.resolve(dossier), { throwIfNoEntry: false });
  return !etat || (etat.isDirectory() && fs.readdirSync(dossier).every((n) => n === '.last-run.json')) ? '' : sansPreuve(dossier);
}

/** Ajoute des lignes au temoin, refait avec sa preuve s'il a du etre efface. @param {string} dossier @param {string} lignes */
function noter(dossier, lignes) {
  const temoin = path.join(dossier, A_RELIRE);
  fs.appendFileSync(temoin, `${fs.existsSync(temoin) ? '' : `${PREUVE}\n`}${lignes}\n`);
}

/**
 * Relit tout ce qu'un essai garde ; efface ce qui ne se garde pas, et le note dans le dossier. Aucune valeur, aucune ligne et
 * aucun message d'erreur n'est dit : ni ici, ni dans la note. Sans la preuve d'un essai, rien n'est lu ni efface.
 * @param {string} dossier @param {(chemin: string) => void} [enlever] @returns {{ lus: number, refus: Refus[] }}
 */
export function relire(dossier, enlever = effacer) {
  const pourquoi = sansPreuve(dossier);
  if (pourquoi) throw new Error(direTout([`${REFUSE}${pourquoi} : rien n'y est lu ni efface`]));
  const valeurs = secrets();
  /** @type {Refus[]} */
  const refus = [...appris.nonLus].map((nom) => ({ nom, pourquoi: 'illisible : rien n a pu lui etre compare' }));
  appris.nonLus.clear();
  let lus = 0;
  const refuser = (/** @type {string} */ rel, /** @type {string} */ pourquoi) => {
    const nom = fauteDe(rel, valeurs) || fauteDe(path.basename(rel), valeurs) ? '(un nom qui porte un jeton)' : redactSecrets(rel);
    let reste = false;
    try { enlever(path.join(dossier, rel)); } catch { reste = true; }
    reste ||= !!fs.lstatSync(path.join(dossier, rel), { throwIfNoEntry: false });
    refus.push({ nom, pourquoi, ...(reste ? { reste } : {}) });
  };
  const parcourir = (/** @type {string} */ rel) => {
    let noms;
    try { noms = fs.readdirSync(path.join(dossier, rel)); } catch { refuser(rel, 'est illisible'); return; }
    for (const nom of noms.sort()) {
      const ici = path.join(rel, nom);
      const etat = fs.lstatSync(path.join(dossier, ici), { throwIfNoEntry: false });
      if (!etat) continue;
      if (fauteDe(nom, valeurs) || fauteDe(ici, valeurs)) refuser(ici, 'porte un jeton dans son nom');
      else if (etat.isDirectory()) parcourir(ici);
      else {
        lus++;
        const faute = fauteDuFichier(path.join(dossier, ici), etat, valeurs);
        if (faute) refuser(ici, faute);
      }
    }
  };
  parcourir('');
  if (refus.length) noter(dossier, refus.map(direUn).join('\n'));
  return { lus, refus };
}

const REFUSE = 'REFUSE : ';
const direUn = (/** @type {Refus} */ r) => `${REFUSE}${r.nom} : ${r.pourquoi}${r.reste ? ' ; A EFFACER A LA MAIN' : ''}`;
const direTout = (/** @type {string[]} */ lignes) => ['ESSAI REFUSE : rien ne se garde sans avoir ete relu. Ce qui suit est efface, sauf mention contraire.', ...lignes.map((l) => `  ${l.slice(REFUSE.length)}`)].join('\n');

/** Pose le temoin, avant que rien ne soit joue ; un temoin deja la y reste, avec ses refus. @param {string} dossier */
export function ouvrirEssai(dossier) {
  const pourquoi = nonOuvrable(dossier);
  if (pourquoi) throw new Error(`un essai reel ne s'ouvre que dans un dossier neuf, vide, ou deja a un essai : ${pourquoi}. Rien n'y est lu ni efface.`);
  fs.mkdirSync(dossier, { recursive: true });
  if (!fs.existsSync(path.join(dossier, A_RELIRE))) fs.writeFileSync(path.join(dossier, A_RELIRE), `${PREUVE}\nIl n a pas encore ete relu en entier : ne rien en garder, ne pas le juger.\n${TEMPORAIRE}${os.tmpdir()}\n`);
  fs.rmSync(path.join(dossier, RELU_EN_ENTIER), { force: true });
}

/**
 * Appele par la configuration, dans le lanceur d'un run reel : Playwright vide son dossier de sortie avant toute autre etape, donc
 * un dossier qui n'est pas a un essai arrete tout ici, et ce qu'un lanceur tue y a note se lit maintenant. @param {string} dossier
 */
export function avantDeJouer(dossier) {
  const pourquoi = nonOuvrable(dossier);
  if (pourquoi) throw new Error(`un essai reel n'ecrit que dans un dossier neuf, vide, ou deja a un essai : ${pourquoi}. Rien n'est joue, lu ni efface.`);
  reprendreLesArrets();
}

/** Pourquoi ce dossier ne se juge pas, ou vide : un refus, un essai arrete avant d'avoir ete relu, ou rien qui dise qu'il l'a ete. @param {string} dossier */
export function refusDe(dossier) {
  const pourquoi = sansPreuve(dossier);
  const temoins = fs.lstatSync(path.resolve(dossier), { throwIfNoEntry: false })?.isDirectory() ? temoinsDe(dossier) : [];
  const lignes = [...new Set(temoins.flatMap((t) => fs.readFileSync(t, 'utf8').split('\n').filter((l) => l.startsWith(REFUSE))))];
  if (temoins.length && !lignes.length) lignes.push(`${REFUSE}l'essai s'est arrete avant d'avoir ete relu : rien n'en est efface`);
  if (pourquoi && !lignes.length) lignes.push(`${REFUSE}${pourquoi}, donc rien ne dit qu'il a ete relu : rien n'en est efface`);
  return lignes.length ? direTout(lignes) : '';
}
/** Les temoins de ce dossier et de ceux qu'il contient, sans suivre un lien. */
const temoinsDe = (/** @type {string} */ dossier) => fs.readdirSync(dossier, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name === A_RELIRE).map((e) => path.join(e.parentPath, e.name));

/** La derniere relecture : le temoin devient RELU_EN_ENTIER, ou elle echoue. Un refus d'avant, ou un temoin reste plus bas, en est un. @param {string} dossier */
export function fermerEssai(dossier) {
  const temoin = path.join(dossier, A_RELIRE);
  relire(dossier);
  viderSiUnProcessusEstMort(dossier);
  const pose = fs.existsSync(temoin);
  const propre = pose && !fs.readFileSync(temoin, 'utf8').includes(REFUSE);
  if (propre) {
    fs.writeFileSync(path.join(dossier, RELU_EN_ENTIER), `${PREUVE}\nRelu en entier : aucun fichier n en a ete refuse.\n`);
    fs.rmSync(temoin);
  }
  const refus = pose ? refusDe(dossier) : direTout([`${REFUSE}le temoin de cet essai n'est plus la`]);
  if (refus) throw new Error(refus);
}

// ---- Tout au long d'un run reel, dans chacun de ses processus

/** Ce que les processus d'un run notent dans son temoin, pour qui le ferme. */
const OUVERT = 'PROCESSUS OUVERT : ';
const RELU = 'PROCESSUS RELU : ';
const BAC = 'BAC : ';
/** Ou ce run fait ses bacs : celui qui le reprend peut avoir un autre dossier temporaire. */
const TEMPORAIRE = 'DOSSIER TEMPORAIRE : ';
const lignesDe = (/** @type {string} */ temoin, /** @type {string} */ debut) => (fs.existsSync(temoin) ? fs.readFileSync(temoin, 'utf8').split('\n').filter((l) => l.startsWith(debut)).map((l) => l.slice(debut.length)) : []);

/** Les dossiers que ce run garde : rien-de-garde-run.ts les dit a ses processus, `--output` compris. */
const VARIABLE_DES_DOSSIERS = 'E2E_A_RELIRE';
/** @param {string[]} dossiers */
export const direLesDossiers = (dossiers) => { process.env[VARIABLE_DES_DOSSIERS] = JSON.stringify(dossiers); };
/** @returns {string[]} */
const dossiersDuRun = () => JSON.parse(process.env[VARIABLE_DES_DOSSIERS] || '[]');

/**
 * Appele par la configuration, que chaque processus de Playwright charge : dans un processus d'essai d'un run reel, tout ce qu'il
 * dit a Playwright est masque, et tout ce que le run garde est relu a sa toute fin, par celui qui a vu passer chaque valeur, meme
 * celle qu'un renouvellement a remplacee. Ailleurs, ne fait rien.
 */
export function relireEnSortant() {
  if (process.env.E2E_REEL !== '1' || process.env.TEST_WORKER_INDEX === undefined || (/** @type {any} */ (appris)).enSortant) return;
  const dossiers = dossiersDuRun();
  if (!dossiers.length) throw new Error('un run reel n\'a pas ete ouvert par rien-de-garde-run.ts : rien ne s\'y joue');
  (/** @type {any} */ (appris)).enSortant = true;
  const moi = `${process.pid}-${Date.now()}`;
  for (const d of dossiers) fs.appendFileSync(path.join(d, A_RELIRE), `${OUVERT}${moi}\n`);
  // Playwright imprime les erreurs, et les met dans ses rapports, telles que ce processus les lui envoie.
  const envoyer = process.send?.bind(process);
  if (envoyer) process.send = (/** @type {any} */ message, /** @type {any[]} */ ...suite) => envoyer(masquer(message), ...suite);
  process.on('exit', () => {
    for (const d of dossiers) {
      relire(d);
      fs.appendFileSync(path.join(d, A_RELIRE), `${RELU}${moi}\n`);
    }
  });
}

/** Note qu'un bac est a ce run, des qu'il est fait : c'est ce qui permet de l'effacer s'il reste. @param {string} bac @param {string[]} [dossiers] */
export function noterBac(bac, dossiers = dossiersDuRun()) {
  for (const d of dossiers) if (!lignesDe(path.join(d, A_RELIRE), BAC).includes(bac)) noter(d, `${BAC}${bac}`);
}

/**
 * Suit le bac d'un essai reel (launchSandboxed, e2e/fixture.mjs) : ses jetons sont appris jusqu'a ce qu'on l'arrete, et il est note,
 * pour que rien-de-garde-run.ts l'efface s'il reste. @param {string} bac @param {string[]} [chezLui] @param {string[]} [dossiers]
 */
export function suivreBac(bac, chezLui, dossiers = dossiersDuRun()) {
  noterBac(bac, dossiers);
  return surveiller(bac, 500, chezLui);
}

/**
 * Les bacs que le run a notes et laisses : leurs jetons sont appris, puis ils sont effaces. Un compte n'y est que par un lien : le
 * lien part, pas ce qu'il montre. Un bac est fait droit dans le dossier temporaire ; ce qui est ailleurs, ou un lien, est dit et laisse. @param {string} dossier
 */
export function effacerLesBacs(dossier) {
  if (sansPreuve(dossier)) return;
  const temoin = path.join(dossier, A_RELIRE);
  // `native` : sous Windows, le dossier temporaire a deux noms, le court et le long.
  const reel = (/** @type {string} */ d) => { try { return fs.realpathSync.native(d); } catch { return ''; } };
  const temporaires = [os.tmpdir(), ...lignesDe(temoin, TEMPORAIRE), ...(process.platform === 'win32' ? [] : ['/tmp'])].map(reel).filter(Boolean);
  for (const bac of new Set(lignesDe(temoin, BAC))) {
    const etat = fs.lstatSync(bac, { throwIfNoEntry: false });
    if (!etat) continue;
    try {
      if (etat.isSymbolicLink()) throw new Error('un lien');
      apprendreSecrets(bac);
      if (!etat.isDirectory() || !temporaires.includes(reel(path.dirname(bac)))) throw new Error('ailleurs');
      fs.rmSync(bac, { recursive: true, force: true, maxRetries: 5 });
    } catch { fs.appendFileSync(temoin, `${direUn({ nom: redactSecrets(bac), pourquoi: 'est un bac reste avec ses cles', reste: true })}\n`); }
  }
}

/** Un processus mort sans avoir relu : ce qu'il etait seul a savoir n'est compare a rien, donc rien ne se garde. @param {string} dossier */
function viderSiUnProcessusEstMort(dossier) {
  const temoin = path.join(dossier, A_RELIRE);
  const relus = lignesDe(temoin, RELU);
  if (lignesDe(temoin, OUVERT).every((p) => relus.includes(p))) return;
  vider(dossier, 'un de ses processus s est arrete avant d\'avoir relu');
}

/** Efface tout ce que ce dossier garde, sauf son temoin, qui dit pourquoi. @param {string} dossier @param {string} pourquoi */
function vider(dossier, pourquoi) {
  let reste = false;
  for (const nom of fs.readdirSync(dossier).filter((n) => n !== A_RELIRE)) try { effacer(path.join(dossier, nom)); } catch { reste = true; }
  noter(dossier, direUn({ nom: 'tout ce que ce run gardait', pourquoi, reste }));
}

// ---- Un lanceur tue

/** Une fiche par lanceur qui tient des dossiers ouverts : son nom dit lequel et depuis quand, son contenu quels dossiers. Rien d'autre. */
const fichesDe = (/** @type {string} */ depot) => path.join(depot, 'test-results', 'essais-ouverts');

/** Note que ce processus tient ces dossiers, avant de les ouvrir. Rend de quoi le retirer, une fois tout relu. @param {string[]} dossiers @param {string} [depot] */
export function tenirOuverts(dossiers, depot = process.cwd()) {
  fs.mkdirSync(fichesDe(depot), { recursive: true });
  const fiche = path.join(fichesDe(depot), `${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(fiche, JSON.stringify(dossiers.map((d) => path.resolve(d))));
  return () => fs.rmSync(fiche, { force: true });
}

/** Un numero de processus ne dit que cela : ce lanceur vit peut-etre encore. Note avant le demarrage de la machine, il est mort. @param {number} pid @param {number} quand */
function vitEncore(pid, quand) {
  if (quand < Date.now() - os.uptime() * 1000 - 60_000) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return (/** @type {any} */ (err)).code === 'EPERM'; }
}

/**
 * Au depart de tout run reel : ce qu'un lanceur tue a laisse. Ses jetons sont morts avec lui, donc rien de ce qu'il gardait ne peut
 * etre relu : ses bacs et ses fichiers partent, la ou un essai a laisse sa preuve et nulle part ailleurs. Un run qui tourne encore,
 * et le dossier qui le contient, ne sont pas touches. @param {string} [depot]
 */
export function reprendreLesArrets(depot = process.cwd()) {
  const la = fichesDe(depot);
  const fiches = (fs.existsSync(la) ? fs.readdirSync(la) : []).map((nom) => {
    const [pid, quand] = nom.split('-').map((n) => parseInt(n, 10));
    /** @type {string[]} */
    let dossiers = [];
    try { dossiers = JSON.parse(fs.readFileSync(path.join(la, nom), 'utf8')); } catch { /* retiree, ou coupee avant que rien ne soit ouvert */ }
    return { fiche: path.join(la, nom), vit: vitEncore(pid, quand), dossiers };
  });
  const tenus = fiches.filter((f) => f.vit).flatMap((f) => f.dossiers);
  const finies = fiches.filter((f) => !f.vit && !f.dossiers.some((d) => tenus.some((t) => t === d || t.startsWith(d + path.sep))));
  const arretes = finies.flatMap((f) => f.dossiers).filter((d) => !sansPreuve(d) && fs.existsSync(path.join(d, A_RELIRE)));
  // Tous les bacs d'abord : un de ces dossiers peut en contenir un autre, avec sa liste.
  for (const d of arretes) effacerLesBacs(d);
  for (const d of arretes) {
    if (sansPreuve(d)) continue;
    vider(d, 'le lanceur de ce run s est arrete avant de l\'avoir relu');
    console.error(`[e2e] a real run was stopped before it was read again, so nothing of it is kept: ${redactSecrets(d)}`);
  }
  for (const { fiche } of finies) fs.rmSync(fiche, { force: true });
  // Ce qui n'a pas pu se lire la n'est pas un refus du run qui commence.
  appris.nonLus.clear();
}

/** Les fichiers et les liens de ce dossier, a toute profondeur, sans suivre un lien ; un dossier qui part ou se ferme est passe. @param {string} dossier @returns {string[]} */
function fichiersDe(dossier) {
  let ici;
  try { ici = fs.readdirSync(dossier, { withFileTypes: true }); } catch { return []; }
  return ici.flatMap((e) => (e.isDirectory() ? fichiersDe(path.join(dossier, e.name)) : [path.join(dossier, e.name)]));
}

/**
 * La marque d'une connexion inventee. Elle est dans chaque valeur, et pas dans un champ a elle : un programme qui recrit sa connexion
 * garde ses valeurs, et peut laisser un champ qu'il ne connait pas. Ses lettres et sa longueur conviennent a un jeton signe.
 */
export const MARQUE = 'tars-connexion-inventee';
/** Ce qu'une connexion dit en clair, et que son programme compare mot pour mot. */
const EN_CLAIR = new Set(['auth_mode', 'last_refresh']);

/** Chaque texte d'une connexion, avec le nom de sa valeur. @param {unknown} v @param {string} [cle] @returns {[string, string][]} */
const textesDe = (v, cle = '') => (typeof v === 'string' ? [[cle, v]] : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => textesDe(x, Array.isArray(v) ? cle : k)) : []);

/** Le texte d'un fichier de connexion invente, que l'essai ecrit dans son bac : le seul chemin pour en faire un. @param {Record<string, unknown>} connexion */
export function connexionInventee(connexion) {
  const texte = JSON.stringify(connexion, (cle, v) => (typeof v !== 'string' || !v || EN_CLAIR.has(cle) || v.includes(MARQUE) ? v : `${v}-${MARQUE}`));
  if (!estInventee(texte)) throw new Error('connexionInventee : aucune valeur ou poser la MARQUE');
  return texte;
}

/** Cette connexion est inventee : elle se lit en entier, et chacune de ses valeurs a la marque. @param {string} texte */
function estInventee(texte) {
  let json;
  try { json = JSON.parse(texte); } catch { return false; }
  const valeurs = textesDe(json).filter(([cle, v]) => v && !(EN_CLAIR.has(cle) && !airDUnJeton(v))).map(([, v]) => v);
  return valeurs.length > 0 && valeurs.every((v) => v.includes(MARQUE));
}

/**
 * Pourquoi un essai qui garde ses traces ne doit pas se lancer, ou vide : son bac mene hors de lui, a un fichier de connexion qui n'a
 * pas la marque, ou porte une cle que lui donne l'environnement de qui le lance. Ce qui n'est pas marque est tenu pour vrai : rien
 * n'est ouvert hors du bac pour le savoir, et seul le nom du programme est dit.
 * @param {string} bac @param {Record<string, string | undefined>} [env] Ce que l'essai donne a l'app.
 */
export function vraiCompteDans(bac, env = {}) {
  if (!fs.existsSync(bac)) return '';
  const racine = fs.realpathSync(bac);
  const textes = Object.values(env).map((v) => String(v ?? ''));
  /** Rien s'il n'y est pas ; `dehors` si un lien le mene hors du bac, sans l'ouvrir ; son texte, ou `illisible`. @param {string} f @returns {{ dehors?: boolean, illisible?: boolean, texte?: string }} */
  const lire = (f) => {
    try { fs.lstatSync(path.join(bac, f)); } catch (err) { return ['ENOENT', 'ENOTDIR'].includes((/** @type {any} */ (err)).code) ? {} : { illisible: true }; }
    let vrai = '';
    try { vrai = fs.realpathSync(path.join(bac, f)); } catch { /* un lien qui ne mene nulle part */ }
    if (!vrai.startsWith(racine + path.sep)) return { dehors: true };
    try {
      const texte = fs.readFileSync(vrai, 'utf8');
      textes.push(texte);
      return { texte };
    } catch { return { illisible: true }; }
  };
  /** @param {string} f @param {string[]} programmes */
  const jugee = (f, programmes) => {
    const { dehors, illisible, texte } = lire(f);
    const qui = `la connexion de ${programmes.join(' ou ')}`;
    if (dehors) return `${qui} mene hors du bac`;
    return illisible || (texte !== undefined && !estInventee(texte)) ? `${qui} n'a pas la marque de connexionInventee()` : '';
  };
  for (const [cli, p] of Object.entries(PROGRAMMES)) {
    for (const f of p.connexion) { const non = jugee(f, [cli]); if (non) return non; }
    if (p.reglages.some((f) => lire(f).dehors)) return `les reglages de ${cli} menent hors du bac`;
  }
  for (const f of ['.tars/app-settings.json', '.tars-private/settings-secrets.json']) if (lire(f).dehors) return 'les reglages de Tars menent hors du bac';
  // Un programme peut avoir son dossier ailleurs dans le bac, comme un second compte : un fichier de connexion s'y reconnait a son nom.
  for (const f of fichiersDe(bac)) {
    const siens = Object.entries(PROGRAMMES).filter(([, p]) => p.connexion.some((c) => path.posix.basename(c) === path.basename(f))).map(([cli]) => cli);
    const non = siens.length ? jugee(path.relative(bac, f), siens) : '';
    if (non) return non;
  }
  // Celle de Claude Code se donne aussi par une variable, depuis le trousseau de macOS.
  const donneeAClaude = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (donneeAClaude && !donneeAClaude.includes(MARQUE)) return 'la connexion de claude, donnee par une variable, n\'a pas la marque de connexionInventee()';
  const donnee = variablesSecretes().find(([, valeur]) => textes.some((t) => t.includes(valeur)));
  return donnee ? `la cle de ${donnee[0]} y est` : '';
}
