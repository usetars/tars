/**
 * Ce que les CLI du bac ont vraiment fait, lu dans leurs propres sessions : chaque message, chaque appel d'outil avec
 * son resultat, et l'agent a qui la session appartient. Les lignes de la matrice jugent la-dessus, jamais sur un ecran :
 * un ecran porte aussi la consigne, donc le mot attendu, meme quand la reponse n'est pas revenue (run du 20/12).
 *
 * - Une session est lue par sa structure (codex, claude, qwen, pi), jamais par le nom de son fichier ; celles d'opencode et
 *   de kilo, son derive, dans leur base SQLite ; celles de grok et d'Antigravity a la place que leur CLI leur donne,
 *   car elles ne portent pas leur identifiant : il est dans leur chemin.
 * - Elle appartient a l'agent que `.tars/agents.json` lui donne (`currentSessionId`, `resumableSessionId`). Une session
 *   que deux agents reclament n'est a personne. Tars ne connait pas les sessions d'opencode : la leur va a l'agent
 *   opencode du meme dossier que Tars nomme a la fin de son premier message, sinon a celui dont le banc a ecrit ce message
 *   (`noterEnvoi`). Un sous-agent suit sa mere.
 *   Tars donne a chaque agent pi un dossier de sessions a lui : tout ce qui s'y trouve est a cet agent.
 * - pi appelle les outils de Tars lui-meme, ou depuis un script de son outil `codemode`, lu alors sans l'executer (codemode.ts).
 * - Un appel et son resultat vont ensemble par leur identifiant ; Antigravity n'en ecrit pas : la, c'est par leur ordre, et
 *   une etape qui manque se dit.
 * - Le dossier de grok ou d'Antigravity peut etre celui d'un compte, ou d'autres sessions sont deja : seules celles ecrites
 *   depuis la naissance du bac sont lues.
 * - Ce qui n'a pas pu etre lu est note (`Bac.anomalies`), avec la cause et le fichier : une ligne jugee la-dessus est
 *   « illisible », jamais verte ni rouge.
 *
 * Tests : __tests__/e2e-matrice-sessions.test.ts. Aucun import de Playwright ici.
 */
import * as fs from 'fs';
import * as path from 'path';
import { appelsDuScript, apparier, resultatsDuScript, type AppelScript } from './codemode';

export const CLIS_LUES = ['claude', 'codex', 'qwen-code', 'opencode', 'kilo', 'pi', 'grok', 'antigravity'] as const;
export type CliLue = (typeof CLIS_LUES)[number];
/** Le banc sait lire les sessions de cette CLI ; sans cela, rien ne prouve un retour et ses lignes ne sont pas jouees. */
export const sessionsLues = (cli: string): boolean => (CLIS_LUES as readonly string[]).includes(cli);

/** Le serveur MCP de Tars qui porte delegate_task, task_status et send_message. */
const SERVEUR_TARS = 'claude-mgr-orchestrator';

export type Texte = {
  /** La place dans la session : comparable a celle des appels. */
  rang: number;
  qui: 'utilisateur' | 'assistant';
  texte: string;
  /** Un message arrive pendant un tour : il ne le termine pas. */
  enCours: boolean;
  /** Dit par un sous-agent de la CLI, pas par l'agent lui-meme. */
  lateral: boolean;
  /** Epoch ms, ou NaN. */
  ts: number;
};

export type Appel = {
  rang: number;
  id: string;
  /** Le serveur MCP, avec des tirets, ou vide pour un outil de la CLI. */
  serveur: string;
  nom: string;
  args: Record<string, unknown>;
  /** Les arguments tels qu'ecrits, pour y chercher un nom de fichier. */
  brut: string;
  lateral: boolean;
  resultat?: string;
  rangResultat?: number;
  echec: boolean;
};

export type Session = {
  id: string; cli: CliLue; fichier: string; textes: Texte[]; appels: Appel[];
  /** Ce que le banc n'a pas su y lire. */
  anomalies: string[];
  /** Quand son fichier ne la dit pas toute, ou en dit plusieurs (une base SQLite) : ses lignes en JSONL, son dossier, sa mere, sa naissance. */
  brut?: string; dossier?: string; mere?: string; creee?: number;
  /** L'agent dont c'est le dossier de sessions (pi). */
  proprietaire?: string;
};

type Json = Record<string, unknown>;
const objet = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const liste = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const chaine = (v: unknown): string => (typeof v === 'string' ? v : '');

const texteDe = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b) => (typeof b === 'string' ? b : chaine(objet(b).text))).filter(Boolean).join('\n');
  return '';
};

const argsDe = (v: unknown): { args: Json; brut: string } => {
  if (typeof v !== 'string') return { args: objet(v), brut: JSON.stringify(v ?? '') };
  try { return { args: objet(JSON.parse(v)), brut: v }; } catch { return { args: {}, brut: v }; }
};

/** `mcp__serveur__outil`, ou l'espace de noms de codex et le nom a part. */
const nomEtServeur = (nom: string, espace = ''): { serveur: string; nom: string } => {
  const tirets = (s: string) => s.replace(/^mcp__/, '').replace(/_/g, '-');
  if (espace.startsWith('mcp__')) return { serveur: tirets(espace), nom };
  // opencode, kilo et pi : `serveur_outil`, dont rien ne dit ou finit le serveur ; seul celui de Tars est cherche.
  const deTars = /^claude[-_]mgr[-_]orchestrator_{1,2}([^_].*)$/.exec(nom);
  if (deTars) return { serveur: SERVEUR_TARS, nom: deTars[1] };
  const m = /^mcp__(.+)__([^_].*)$/.exec(nom);
  return m ? { serveur: tirets(m[1]), nom: m[2] } : { serveur: '', nom };
};

class Lecture {
  textes: Texte[] = [];
  appels: Appel[] = [];
  anomalies: string[] = [];
  /** Les lignes qui portent un message, et celles dont la forme est connue. */
  porteuses = 0;
  connues = 0;
  private parId = new Map<string, { appel: Appel; sources: Set<string> }>();
  private place = 0;
  lateral = false;
  ts = NaN;
  /** Les scripts de pi qui n'appellent que des outils de Tars, et combien d'appels chacun. */
  scripts = new Map<string, AppelScript[]>();

  rang(): number { return ++this.place; }

  texte(qui: Texte['qui'], texte: string, enCours = false): void {
    if (texte.trim()) this.textes.push({ rang: this.rang(), qui, texte, enCours, lateral: this.lateral, ts: this.ts });
  }

  /** `source` : codex ecrit un meme appel sous deux formes, avec un seul identifiant ; deux fois la meme est une repetition. */
  appel(id: string, nom: string, arguments_: unknown, espace = '', source = 'appel'): void {
    const connu = this.parId.get(id);
    if (connu && !connu.sources.has(source)) { connu.sources.add(source); return; }
    if (connu) this.anomalies.push(`identifiant d'appel repete (${id})`);
    const a: Appel = { rang: this.rang(), id, ...nomEtServeur(nom, espace), ...argsDe(arguments_), lateral: this.lateral, echec: false };
    this.appels.push(a);
    if (id) this.parId.set(id, { appel: a, sources: new Set([source]) });
  }

  resultat(id: string, texte: string, echec: boolean): void {
    const a = this.parId.get(id)?.appel;
    if (!a) { this.anomalies.push(`resultat sans appel (${id || 'sans identifiant'})`); return; }
    a.resultat = texte;
    a.rangResultat = this.rang();
    a.echec = a.echec || echec;
  }
}

const lireCodex = (l: Lecture, j: Json): void => {
  const p = objet(j.payload);
  const type = chaine(p.type);
  if (j.type === 'event_msg' && type === 'item_completed') {
    // Un appel MCP que le journal ne garde que sous cette forme, et pour les autres, s'il a echoue.
    const item = objet(p.item);
    if (item.type !== 'McpToolCall') return;
    const id = chaine(item.id);
    const r = objet(item.result);
    l.appel(id, chaine(item.tool), item.arguments, `mcp__${chaine(item.server)}`, 'item');
    l.resultat(id, texteDe(r.content), r.isError === true);
    return;
  }
  if (j.type !== 'response_item') return;
  l.porteuses++;
  if (/^(message|reasoning)$|_(call|output)$/.test(type)) l.connues++;
  if (type === 'message') {
    if (p.role === 'user') l.texte('utilisateur', texteDe(p.content));
    if (p.role === 'assistant') l.texte('assistant', texteDe(p.content));
  } else if (type.endsWith('_call_output')) {
    l.resultat(chaine(p.call_id), texteDe(p.output) || texteDe(objet(p.output).content), false);
  } else if (type.endsWith('_call')) {
    l.appel(chaine(p.call_id), chaine(p.name) || type, p.arguments ?? p.input ?? p.action, chaine(p.namespace));
  }
};

const lireQwen = (l: Lecture, j: Json): void => {
  for (const brut of liste(objet(j.message).parts)) {
    const part = objet(brut);
    if (j.type === 'tool_result') {
      const fr = objet(part.functionResponse);
      const rep = objet(fr.response);
      const tcr = objet(j.toolCallResult);
      const statut = chaine(tcr.status);
      l.resultat(chaine(fr.id) || chaine(tcr.callId), chaine(rep.output) || chaine(rep.error), rep.error !== undefined || (!!statut && statut !== 'success'));
    } else if (part.functionCall) {
      const fc = objet(part.functionCall);
      const args = objet(fc.args);
      // Les outils MCP de qwen passent par `tool_call`, qui porte le vrai nom et les vrais arguments.
      if (fc.name === 'tool_call' && typeof args.name === 'string') l.appel(chaine(fc.id), args.name, args.arguments);
      else l.appel(chaine(fc.id), chaine(fc.name), fc.args);
    } else if (part.thought !== true) {
      l.texte(j.type === 'user' ? 'utilisateur' : 'assistant', chaine(part.text), j.subtype === 'mid_turn_user_message');
    }
  }
};

const lireClaude = (l: Lecture, j: Json): void => {
  if (j.type === 'attachment') {
    const a = objet(j.attachment);
    if (a.type === 'queued_command') l.texte('utilisateur', texteDe(a.prompt), true);
    return;
  }
  const m = objet(j.message);
  // Ecrit par la CLI elle-meme (une erreur d'API), pas par le modele.
  if (j.type === 'assistant' && m.model === '<synthetic>') return;
  if (j.type === 'user' && (j.isMeta === true || j.isCompactSummary === true)) return;
  if (typeof m.content === 'string') { l.texte(j.type === 'user' ? 'utilisateur' : 'assistant', m.content); return; }
  for (const brut of liste(m.content)) {
    const b = objet(brut);
    if (b.type === 'text') l.texte(j.type === 'user' ? 'utilisateur' : 'assistant', chaine(b.text));
    if (b.type === 'tool_use') l.appel(chaine(b.id), chaine(b.name), b.input);
    if (b.type === 'tool_result') l.resultat(chaine(b.tool_use_id), texteDe(b.content), b.is_error === true);
  }
};

const OUTIL_DE_TARS = /(?:delegate_task|task_status|send_message)\b/;

/** Un script de pi : ses appels a Tars prennent sa place. Sinon il reste un outil comme un autre, illisible s'il cite Tars. */
const appelPi = (l: Lecture, id: string, nom: string, arguments_: unknown): void => {
  const code = chaine(objet(arguments_).code);
  const lus = nom === 'codemode' ? appelsDuScript(code) : undefined;
  if (lus?.length && lus.every((x) => nomEtServeur(x.nom).serveur === SERVEUR_TARS)) {
    l.scripts.set(id, lus);
    for (const [i, x] of lus.entries()) l.appel(`${id}#${i}`, x.nom, x.args);
    return;
  }
  l.appel(id, nom, arguments_);
  const a = l.appels[l.appels.length - 1];
  // Un script qui n'appelle rien cherche seulement un outil.
  if (a.serveur === SERVEUR_TARS || lus?.length === 0 || !OUTIL_DE_TARS.test(a.brut)) return;
  const ligne = (code || a.brut).split('\n').find((x) => OUTIL_DE_TARS.test(x)) ?? '';
  l.anomalies.push(`outil de Tars cite dans un appel de ${a.nom} (${a.id}), a lire a la main : ${ligne.trim().slice(0, 200)}`);
};

const resultatPi = (l: Lecture, id: string, contenu: unknown, echec: boolean): void => {
  const appels = l.scripts.get(id);
  if (!appels) { l.resultat(id, texteDe(contenu), echec); return; }
  // Le script a echoue : aucun de ses appels n'a rien rendu.
  if (echec) { for (const i of appels.keys()) l.resultat(`${id}#${i}`, texteDe(contenu), true); return; }
  const rendus = resultatsDuScript(liste(contenu).map((b) => chaine(objet(b).text)));
  if (rendus && apparier(appels, rendus)) { for (const [i, x] of rendus.entries()) l.resultat(`${id}#${i}`, x.texte, x.echec); return; }
  if (appels.some((x) => !x.nom.endsWith('send_message'))) l.anomalies.push(`resultat d'un script de pi qui ne se rend pas a ses appels (${id})`);
};

const lirePi = (l: Lecture, j: Json): void => {
  if (j.type !== 'message') return;
  const m = objet(j.message);
  l.porteuses++;
  if (!['system', 'user', 'assistant', 'toolResult'].includes(chaine(m.role))) return;
  l.connues++;
  if (m.role === 'user') l.texte('utilisateur', texteDe(m.content));
  if (m.role === 'toolResult') resultatPi(l, chaine(m.toolCallId), m.content, m.isError === true);
  if (m.role !== 'assistant') return;
  for (const brut of liste(m.content)) {
    const b = objet(brut);
    if (b.type === 'text') l.texte('assistant', chaine(b.text));
    if (b.type === 'toolCall') appelPi(l, chaine(b.id), chaine(b.name), b.arguments);
  }
};

/** Une session, ou rien si le fichier est vide. `racine` : la CLI dont c'est le dossier, quand aucune ligne ne la dit. */
const lireFichier = (fichier: string, racine: CliLue): Session | undefined => {
  const l = new Lecture();
  let id = '';
  let cli: CliLue | undefined;
  const lignes = fs.readFileSync(fichier, 'utf8').split('\n');
  if (!lignes.some((x) => x.trim())) return undefined;
  for (const [n, ligne] of lignes.entries()) {
    if (!ligne.trim()) continue;
    let j: Json;
    try { j = objet(JSON.parse(ligne)); } catch {
      l.anomalies.push(n === lignes.length - 1 ? 'derniere ligne ecrite a moitie' : `ligne ${n + 1} illisible (JSON invalide)`);
      continue;
    }
    if (j.type === 'session_meta') {
      cli = 'codex';
      const p = objet(j.payload);
      id = id || chaine(p.id) || chaine(p.session_id);
    }
    if (j.type === 'session' && racine === 'pi') { cli = 'pi'; id = chaine(j.id); }
    l.ts = Date.parse(chaine(j.timestamp));
    if (racine === 'pi') { lirePi(l, j); continue; }
    if (cli === 'codex') { lireCodex(l, j); continue; }
    l.lateral = j.isSidechain === true;
    id = chaine(j.sessionId) || id;
    const { parts, content } = objet(j.message);
    const lue = ['user', 'assistant', 'tool_result', 'attachment'].includes(chaine(j.type));
    if (lue || j.message) l.porteuses++;
    if (!lue) continue;
    if (Array.isArray(parts) || Array.isArray(content) || typeof content === 'string' || j.attachment) l.connues++;
    if (Array.isArray(parts)) { cli = 'qwen-code'; lireQwen(l, j); }
    else { cli = cli ?? 'claude'; lireClaude(l, j); }
  }
  if (!id || (l.porteuses > 0 && l.connues === 0)) l.anomalies.unshift('format de session inconnu');
  const proprietaire = racine === 'pi' ? { proprietaire: path.basename(path.dirname(fichier)) } : {};
  return { id, cli: cli ?? racine, fichier, textes: l.textes, appels: l.appels, anomalies: l.anomalies, ...proprietaire };
};

type ResultatLu = { texte: string; echec: boolean };
type TourLu = { debut: number; fin: number };

/** Ce que grok s'ecrit a lui-meme : l'agent n'a pas recu de message, et son tour continue (terminal-answer.ts, GROK_SYNTHETIC_PROMPTS). */
const GROK_A_LUI_MEME = /^(<system_notification>|Briefly inform the user about the task result|The beginning of the above subagent|(A worker|Workers|A background command|Background commands|A teammate's agent|Teammates' agents)\b|Perform any necessary follow-up|The user is actively driving|These notifications arrived)/;

/** Un message de grok : ce qui a ete tape, et sa minute, la seule heure que sa session en garde. */
const messageGrok = (brut: string): { texte: string; minute: number } => {
  const h = /<timestamp>\w+, (\w{3})\w* (\d+), (\d{4}), (\d+):(\d+) (AM|PM) \(UTC(?:([+-]\d+)(?::(\d+))?)?\)<\/timestamp>/.exec(brut);
  const mois = h ? ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(h[1]) : -1;
  const decalage = h?.[7] ? Number(h[7]) * 60 + (h[7].startsWith('-') ? -1 : 1) * Number(h[8] ?? 0) : 0;
  const minute = h && mois >= 0 ? Date.UTC(Number(h[3]), mois, Number(h[2]), (Number(h[4]) % 12) + (h[6] === 'PM' ? 12 : 0), Number(h[5]) - decalage) : NaN;
  return { texte: (/<user_query>\n?([\s\S]*?)\n?<\/user_query>/.exec(brut)?.[1] ?? brut.replace(/<timestamp>[^<]*<\/timestamp>\s*/, '')).trim(), minute };
};

/** Les tours de chaque session de grok, a la milliseconde, d'apres son journal ; vide sans lui. */
const toursGrok = (journal: string): Map<string, TourLu[]> => {
  const out = new Map<string, TourLu[]>();
  if (!fs.existsSync(journal)) return out;
  const ouverts = new Map<string, TourLu>();
  for (const ligne of fs.readFileSync(journal, 'utf8').split('\n')) {
    if (!ligne.includes('agent-host live turn ')) continue;
    const j = objet(json(ligne));
    const tour = `${chaine(j.sid)} ${chaine(objet(j.ctx).turn_id)}`;
    const quand = Date.parse(chaine(j.ts));
    if (j.msg === 'agent-host live turn started') {
      const t = { debut: quand, fin: NaN };
      ouverts.set(tour, t);
      out.set(chaine(j.sid), [...(out.get(chaine(j.sid)) ?? []), t]);
    }
    const ouvert = ouverts.get(tour);
    if (ouvert && j.msg === 'agent-host live turn settled') ouvert.fin = quand;
  }
  return out;
};

/** Les resultats d'outils d'une session de grok, par identifiant d'appel : sa base en tient d'autres, qui ne sont pas du JSON. */
const resultatsGrok = (fichier: string): Map<string, ResultatLu> => {
  const out = new Map<string, ResultatLu>();
  const db = ouvrirBase(fichier);
  try {
    for (const { value } of db.prepare('SELECT value FROM cursorDiskKV').all()) {
      const j = json(typeof value === 'string' ? value : new TextDecoder().decode(value as Uint8Array));
      if (j?.role !== 'tool') continue;
      for (const b of liste(j.content).map(objet)) {
        if (b.type !== 'tool-result') continue;
        // Un outil MCP peut rendre son texte, ou l'objet du protocole ecrit en JSON.
        const mcp = typeof b.result === 'string' ? json(b.result) : objet(b.result);
        const texte = (Array.isArray(mcp?.content) ? texteDe(mcp?.content) : texteDe(b.result)) || texteDe(b.experimental_content);
        out.set(chaine(b.toolCallId), { texte, echec: b.isError === true || mcp?.isError === true || /^(Error|Rejected): /.test(texte) });
      }
    }
  } finally { db.close(); }
  return out;
};

/** Une session de grok : ses mots et ses appels dans sa transcription, leurs resultats dans sa base, ses heures dans le journal. */
const lireGrok = (fichier: string, home: string, tours: Map<string, TourLu[]>): Session => {
  const l = new Lecture();
  const id = path.basename(fichier, '.jsonl');
  const morceaux = fichier.split(path.sep);
  const sous = morceaux.lastIndexOf('subagents');
  l.lateral = sous > 0;
  const base = path.join(home, '.grok', 'agent-host', 'sessions', id, 'session.sqlite');
  let resultats: Map<string, ResultatLu> | undefined;
  let pourquoi = 'absente';
  if (fs.existsSync(base)) {
    try { resultats = resultatsGrok(base); } catch (err) { pourquoi = `illisible (${err instanceof Error ? err.message : String(err)})`; }
  }
  const texteFichier = fs.readFileSync(fichier, 'utf8');
  const lignes = texteFichier.split('\n');
  const siens = [...(tours.get(id) ?? [])];
  let tour: TourLu | undefined;
  /** Les appels de la derniere ligne qui en a, sans resultat dans la base. */
  let attendus: string[] = [];
  const gardes: string[] = [];
  for (const [n, ligne] of lignes.entries()) {
    if (!ligne.trim()) continue;
    const j = json(ligne);
    if (!j) { l.anomalies.push(n === lignes.length - 1 ? 'derniere ligne ecrite a moitie' : `ligne ${n + 1} illisible (JSON invalide)`); continue; }
    if (j.type !== undefined && j.role === undefined) continue;
    l.porteuses++;
    const content = objet(j.message).content;
    if ((j.role !== 'user' && j.role !== 'assistant') || !(Array.isArray(content) || typeof content === 'string')) continue;
    l.connues++;
    if (j.role === 'user') {
      attendus = [];
      const { texte, minute } = messageGrok(texteDe(content));
      // Le tour que ce message ouvre commence dans sa minute ; un tour plus ancien n'est pas le sien.
      while (siens.length && siens[0].debut < minute - 5_000) siens.shift();
      tour = siens.length && siens[0].debut < minute + 65_000 ? siens.shift() : undefined;
      l.ts = tour?.debut ?? NaN;
      l.texte('utilisateur', texte, GROK_A_LUI_MEME.test(texte));
      continue;
    }
    // La fin du tour : grok ne dit pas l'heure d'une phrase.
    l.ts = tour?.fin ?? NaN;
    if (resultats) for (const a of attendus) l.anomalies.push(`appel sans resultat dans la base (${a})`);
    attendus = [];
    if (typeof content === 'string') l.texte('assistant', content);
    for (const b of liste(content).map(objet)) {
      if (b.type === 'text') l.texte('assistant', chaine(b.text));
      if (b.type !== 'tool_use') continue;
      const appel = chaine(b.id);
      const input = objet(b.input);
      // Les outils MCP de grok passent par `CallDynamicTool`, qui porte le serveur, le vrai nom et les vrais arguments.
      if (b.name === 'CallDynamicTool') l.appel(appel, chaine(input.toolName), input.arguments, input.namespace ? `mcp__${chaine(input.namespace)}` : '');
      else l.appel(appel, chaine(b.name), b.input);
      const r = resultats?.get(appel);
      if (!r) { attendus.push(appel); continue; }
      l.resultat(appel, r.texte, r.echec);
      gardes.push(JSON.stringify({ resultat: appel, ...r }));
    }
  }
  if (l.porteuses > 0 && l.connues === 0) l.anomalies.unshift('format de session inconnu');
  if (!resultats && l.appels.length) l.anomalies.push(`base des resultats ${pourquoi}`);
  return {
    id, cli: 'grok', fichier, textes: l.textes, appels: l.appels, anomalies: l.anomalies,
    brut: `${texteFichier}${gardes.map((g) => `${g}\n`).join('')}`, ...(sous > 0 ? { mere: morceaux[sous - 1] } : {}),
  };
};

/** Une conversation d'Antigravity : des etapes numerotees, ou le resultat d'un appel est une etape qui le suit sans le nommer. */
const lireAgy = (fichier: string): Session => {
  const l = new Lecture();
  const id = path.basename(path.resolve(fichier, '..', '..', '..'));
  if (path.basename(fichier) !== 'transcript_full.jsonl') l.anomalies.push('transcript_full.jsonl absent : il ne reste que la version raccourcie');
  const lignes = l.anomalies.length ? [] : fs.readFileSync(fichier, 'utf8').split('\n');
  let attendus: string[] = [];
  let suivante = 0;
  for (const [n, ligne] of lignes.entries()) {
    if (!ligne.trim()) continue;
    const j = json(ligne);
    if (!j) { l.anomalies.push(n === lignes.length - 1 ? 'derniere ligne ecrite a moitie' : `ligne ${n + 1} illisible (JSON invalide)`); suivante = NaN; continue; }
    l.porteuses++;
    const etape = Number(j.step_index);
    if (!Number.isInteger(etape)) continue;
    l.connues++;
    // Apres un trou, rien ne dit plus a quel appel va un resultat : ceux d'avant n'en recoivent plus.
    if (!Number.isNaN(suivante) && etape !== suivante) { l.anomalies.push(`etape ${suivante} de la conversation absente`); attendus = []; }
    suivante = etape + 1;
    if (liste(j.truncated_fields).length) l.anomalies.push(`etape ${etape} coupee (${liste(j.truncated_fields).join(', ')})`);
    l.ts = Date.parse(chaine(j.created_at));
    const texte = chaine(j.content);
    if (j.type === 'USER_INPUT') {
      attendus = [];
      l.texte('utilisateur', (/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(texte)?.[1] ?? texte).trim());
    } else if (j.source === 'MODEL' && j.type === 'PLANNER_RESPONSE') {
      for (const a of attendus) l.anomalies.push(`appel sans resultat (${a})`);
      l.texte('assistant', texte);
      attendus = liste(j.tool_calls).map((x, k) => {
        const t = objet(x);
        const args = objet(t.args);
        const appel = `${etape}:${k}`;
        if (t.name === 'call_mcp_tool') l.appel(appel, chaine(args.ToolName), args.Arguments, `mcp__${chaine(args.ServerName)}`);
        else l.appel(appel, chaine(t.name), t.args);
        return appel;
      });
    } else if (j.source === 'MODEL') {
      const appel = attendus.shift() ?? '';
      if (j.status === 'RUNNING' && appel) continue;
      l.resultat(appel, texte.replace(/^Created At: [^\n]*\n(?:Completed At: [^\n]*\n)?(?:\(?Duration: [^\n]*\n)?/, ''), j.status !== 'DONE');
    }
  }
  if (l.porteuses > 0 && l.connues === 0) l.anomalies.unshift('format de session inconnu');
  return { id, cli: 'antigravity', fichier, textes: l.textes, appels: l.appels, anomalies: l.anomalies };
};

type Rangee = Record<string, unknown>;
type Base = { prepare(sql: string): { all(...p: unknown[]): Rangee[] }; exec(sql: string): void; close(): void };

/** Le SQLite de Node, sans module natif : celui du depot est compile pour Electron. */
const ouvrirBase = (fichier: string): Base => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as unknown as { DatabaseSync: new (f: string, o: object) => Base };
  return new DatabaseSync(fichier, { readOnly: true, timeout: 1000 });
};

const json = (v: unknown): Json | undefined => { try { return objet(JSON.parse(chaine(v))); } catch { return undefined; } };

/** Un message d'opencode : ses textes et ses appels, chacun une `part`. Un appel et son resultat sont la meme. */
const lireMessageBase = (l: Lecture, role: string, parts: Rangee[], quand: number): void => {
  for (const r of parts) {
    const p = json(r.data);
    if (!p) { l.anomalies.push(`part ${chaine(r.id)} illisible (JSON invalide)`); continue; }
    l.ts = Number(objet(p.time).end) || quand;
    if (p.type === 'text' && p.synthetic !== true) l.texte(role === 'user' ? 'utilisateur' : 'assistant', chaine(p.text));
    if (p.type !== 'tool') continue;
    const etat = objet(p.state);
    const id = chaine(p.callID);
    l.appel(id, chaine(p.tool), etat.input);
    if (etat.status === 'completed') l.resultat(id, chaine(etat.output), false);
    else if (etat.status === 'error') l.resultat(id, chaine(etat.error), true);
  }
};

/** Toutes les sessions d'une base d'opencode ou de kilo, d'un seul regard : leurs CLI y ecrivent pendant la lecture. */
const lireBase = (fichier: string, cli: CliLue): Session[] => {
  let db: Base | undefined;
  try {
    db = ouvrirBase(fichier);
    db.exec('BEGIN');
    const messages = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created, id');
    const parts = db.prepare('SELECT id, data FROM part WHERE message_id = ? ORDER BY id');
    return db.prepare('SELECT id, parent_id, directory, time_created FROM session ORDER BY time_created, id').all().map((s): Session => {
      const l = new Lecture();
      const brut = [JSON.stringify({ session: s })];
      const mere = chaine(s.parent_id);
      l.lateral = !!mere;
      for (const m of messages.all(s.id)) {
        const siennes = parts.all(m.id);
        brut.push(JSON.stringify({ message: m }), ...siennes.map((p) => JSON.stringify({ part: p })));
        const role = chaine(json(m.data)?.role);
        l.porteuses++;
        if (role !== 'user' && role !== 'assistant') { l.anomalies.push(`message ${chaine(m.id)} sans role connu`); continue; }
        lireMessageBase(l, role, siennes, Number(m.time_created));
      }
      return {
        id: chaine(s.id), cli, fichier, textes: l.textes, appels: l.appels, anomalies: l.anomalies,
        brut: `${brut.join('\n')}\n`, dossier: chaine(s.directory), creee: Number(s.time_created), ...(mere ? { mere } : {}),
      };
    });
  } catch (err) {
    return [{ id: '', cli, fichier, textes: [], appels: [], anomalies: [`base illisible (${err instanceof Error ? err.message : String(err)})`], brut: '' }];
  } finally { db?.close(); }
};

/** Les bases SQLite des CLI qui en ont une, depuis le bac. */
const BASES: Partial<Record<CliLue, string[]>> = { opencode: ['.local', 'share', 'opencode', 'opencode.db'], kilo: ['.local', 'share', 'kilo', 'kilo.db'] };
const RACINES: Partial<Record<CliLue, string[]>> = { codex: ['.codex', 'sessions'], claude: ['.claude', 'projects'], 'qwen-code': ['.qwen', 'projects'], pi: ['.tars', 'pi', 'sessions'],
  grok: ['.grok', 'agent-host', 'projects'], antigravity: ['.gemini', 'antigravity-cli', 'brain'],
};
/** Ce qui est une session dans ces dossiers, qui tiennent aussi des copies : le sous-agent de grok, la version courte d'Antigravity. */
const EST_SESSION: Partial<Record<CliLue, (fichier: string) => boolean>> = {
  grok: (f) => path.basename(path.dirname(f)) !== 'subagents' || !fs.existsSync(path.join(f.replace(/\.jsonl$/, ''), path.basename(f))),
  antigravity: (f) => path.basename(path.dirname(f)) === 'logs'
    && (path.basename(f) === 'transcript_full.jsonl' || (path.basename(f) === 'transcript.jsonl' && !fs.existsSync(path.join(path.dirname(f), 'transcript_full.jsonl')))),
};

/** Tous les fichiers de session du bac, lisibles ou non, hors des bases SQLite. */
export function fichiersDeSession(home: string): { fichier: string; cli: CliLue }[] {
  const out: { fichier: string; cli: CliLue }[] = [];
  // Le dossier d'un compte, mis dans le bac par un lien (matrix-live.ts), garde les sessions d'avant.
  const depuis = (cli: CliLue): number => {
    const lien = path.join(home, (RACINES[cli] ?? [''])[0]);
    return fs.lstatSync(lien, { throwIfNoEntry: false })?.isSymbolicLink() ? fs.statSync(home).birthtimeMs : 0;
  };
  const walk = (dir: string, cli: CliLue, seuil: number) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, cli, seuil);
      else if (ent.name.endsWith('.jsonl') && (EST_SESSION[cli]?.(full) ?? true) && fs.statSync(full).mtimeMs >= seuil) out.push({ fichier: full, cli });
    }
  };
  for (const cli of CLIS_LUES) { const racine = RACINES[cli]; if (racine) walk(path.join(home, ...racine), cli, depuis(cli)); }
  return out;
}

/** Toutes les sessions des CLI du bac. */
export const lireSessions = (home: string): Session[] => {
  const fichiers = fichiersDeSession(home);
  const tours = fichiers.some((f) => f.cli === 'grok') ? toursGrok(path.join(home, '.grok', 'logs', 'unified.jsonl')) : new Map<string, TourLu[]>();
  const lire = ({ fichier, cli }: { fichier: string; cli: CliLue }) =>
    (cli === 'grok' ? lireGrok(fichier, home, tours) : cli === 'antigravity' ? lireAgy(fichier) : lireFichier(fichier, cli));
  return [
    ...fichiers.map(lire).filter((s): s is Session => !!s),
    ...CLIS_LUES.flatMap((cli) => {
      const base = BASES[cli] && path.join(home, ...BASES[cli]);
      return base && fs.existsSync(base) ? lireBase(base, cli) : [];
    }),
  ];
};

/** Ce que le banc ecrit a chaque agent, avant de le taper : la preuve de qui a ouvert une session que Tars ne connait pas. */
type Envoi = { agent: string; texte: string; a: number };
const fichierEnvois = (home: string): string => path.join(home, '.matrice-envois.jsonl');
export function noterEnvoi(home: string, agent: string, texte: string, a = Date.now()): void {
  fs.appendFileSync(fichierEnvois(home), `${JSON.stringify({ agent, texte, a })}\n`);
}
const lireEnvois = (home: string): Envoi[] =>
  (fs.existsSync(fichierEnvois(home)) ? fs.readFileSync(fichierEnvois(home), 'utf8').split('\n').filter(Boolean).map((x) => JSON.parse(x) as Envoi) : []);

const plie = (s: string): string => s.replace(/\s+/g, ' ').trim();
const reel = (d: string): string => { try { return fs.realpathSync(d); } catch { return d; } };

/** Ce que Tars ajoute au premier message d'une session qu'il ouvre : qui est l'agent (electron/services/api-routes/agent-routes.ts). */
const PRESENTATION = /\n\nMessage from Tars: \n\[Tars: you are agent "[^\n]*?" \(id ([^\s()]+)\), /;

/** L'agent d'une session d'opencode : celui de son dossier que Tars y nomme ; sinon celui a qui le banc a ecrit son premier message en dernier avant elle. */
const agentParMessage = (s: Session, agents: Json[], envois: Envoi[]): string | undefined => {
  const entier = s.textes.find((t) => t.qui === 'utilisateur')?.texte ?? '';
  const nomme = PRESENTATION.exec(entier)?.[1];
  const premier = plie(entier);
  if (!premier || s.creee === undefined) return undefined;
  const siens = agents.filter((a) => a.provider === s.cli && reel(chaine(a.projectPath)) === reel(s.dossier ?? '')).map((a) => chaine(a.id));
  if (nomme) return siens.includes(nomme) ? nomme : undefined;
  return envois.filter((e) => siens.includes(e.agent) && e.a <= s.creee! && plie(e.texte) === premier).pop()?.agent;
};

/** Ce que le banc n'a pas su lire : la cause, le fichier depuis le bac, et l'agent quand on le connait. */
export type Anomalie = { cause: string; fichier: string; agent?: string };
/** Ce que le bac dit de ses agents : leurs sessions, d'apres le seul `.tars/agents.json`, et ce qui n'a pas pu etre lu. */
export type Bac = { sessions: Session[]; par: Map<string, Session[]>; anomalies: Anomalie[] };

/** Les agents de `.tars/agents.json`, ou rien s'il manque, est ecrit a moitie ou n'a pas la forme connue. */
const lireAgents = (fichier: string): unknown[] | undefined => {
  try {
    const lus: unknown = JSON.parse(fs.readFileSync(fichier, 'utf8'));
    const agents = Array.isArray(lus) ? lus : objet(lus).agents;
    return Array.isArray(agents) ? agents : undefined;
  } catch { return undefined; }
};

/** Lit le bac. `codes` : les mots de la ligne, qu'une session sans agent ne doit pas porter. */
export function lireBac(home: string, codes: string[] = []): Bac {
  const out = new Map<string, Session[]>();
  const anomalies: Anomalie[] = [];
  const agentsJson = path.join('.tars', 'agents.json');
  const agents = lireAgents(path.join(home, agentsJson));
  if (!agents) anomalies.push({ cause: 'agents.json absent ou illisible', fichier: agentsJson });
  const agentDe = new Map<string, string>();
  const disputees = new Set<string>();
  for (const brut of agents ?? []) {
    const a = objet(brut);
    for (const s of new Set([chaine(a.currentSessionId), chaine(a.resumableSessionId)])) {
      if (!s) continue;
      if (agentDe.has(s)) disputees.add(s);
      agentDe.set(s, chaine(a.id));
    }
  }
  const sessions = lireSessions(home);
  const envois = lireEnvois(home);
  const parId = new Map(sessions.map((s) => [s.id, s]));
  const aQui = (s: Session, vues = new Set<string>()): string | undefined => {
    const mere = s.mere && !vues.has(s.id) ? parId.get(s.mere) : undefined;
    if (mere) return aQui(mere, vues.add(s.id));
    if (s.proprietaire) return s.proprietaire;
    if (disputees.has(s.id)) return undefined;
    return agentDe.get(s.id) ?? (s.cli === 'opencode' ? agentParMessage(s, (agents ?? []).map(objet), envois) : undefined);
  };
  for (const s of sessions) {
    const agent = aQui(s);
    if (agent) out.set(agent, [...(out.get(agent) ?? []), s]);
    const causes = [...s.anomalies, ...formesInconnues(s)];
    if (!agent && agents && codes.length) {
      const brut = s.brut ?? fs.readFileSync(s.fichier, 'utf8');
      if (codes.some((c) => brut.includes(c))) causes.push('session sans agent dans agents.json, qui porte un mot de la ligne');
    }
    anomalies.push(...causes.map((cause) => ({ cause, fichier: path.relative(home, s.fichier), agent })));
  }
  return { sessions, par: out, anomalies };
}

/** Les sessions de chaque agent, d'apres le seul `.tars/agents.json` du bac. */
export const sessionsParAgent = (home: string): Map<string, Session[]> => lireBac(home).par;

/** Ce qui n'a pas pu etre lu et touche ces agents : leurs sessions, et les fichiers dont on ne sait pas a qui ils sont. */
export const anomaliesDe = (bac: Pick<Bac, 'anomalies'>, agents: string[]): Anomalie[] =>
  bac.anomalies.filter((a) => !a.agent || agents.includes(a.agent));

export const direAnomalies = (xs: Anomalie[]): string => [...new Set(xs.map((a) => `${a.cause} dans ${a.fichier}`))].join(' ; ');

/** Comment Tars annonce l'agent qui ecrit : le debut de tout message livre dans un terminal. */
export const enveloppe = (nom: string, id: string): string => `Message from agent ${JSON.stringify(nom)} (${JSON.stringify(id)})`;

/** Le texte porte chaque aiguille, l'une apres l'autre. */
export const contientDansLOrdre = (texte: string, aiguilles: string[]): boolean => {
  let a = 0;
  for (const aiguille of aiguilles) {
    const i = texte.indexOf(aiguille, a);
    if (i < 0) return false;
    a = i + aiguille.length;
  }
  return true;
};

/** Un tour : le message qui l'ouvre, et la reponse finale si elle est ecrite. */
export type Tour = { session: Session; debut: number; tsDebut: number; reponse?: string; tsReponse: number };

/**
 * Les tours qu'un message portant ces aiguilles a ouverts. La reponse finale est le dernier texte du tour, sans appel
 * d'outil apres lui : une phrase dite avant un outil n'en est pas une.
 */
export function toursDe(sessions: Session[], aiguilles: string[]): Tour[] {
  const out: Tour[] = [];
  for (const session of sessions) {
    const textes = session.textes.filter((t) => !t.lateral);
    for (const t of textes) {
      if (t.qui !== 'utilisateur' || !contientDansLOrdre(t.texte, aiguilles)) continue;
      const fin = textes.find((x) => x.rang > t.rang && x.qui === 'utilisateur' && !x.enCours)?.rang ?? Infinity;
      const dernier = textes.filter((x) => x.qui === 'assistant' && x.rang > t.rang && x.rang < fin).pop();
      const outilApres = dernier && session.appels.some((a) => !a.lateral && a.rang > dernier.rang && a.rang < fin);
      out.push({
        session, debut: t.rang, tsDebut: t.ts,
        ...(dernier && !outilApres ? { reponse: dernier.texte.trim() } : {}), tsReponse: dernier && !outilApres ? dernier.ts : NaN,
      });
    }
  }
  return out;
}

/** Ce que Tars a rendu au demandeur pour une tache finie d'un agent. */
export type Retour = { appel: Appel; texte: string };

const estTars = (a: Appel): boolean => a.serveur === SERVEUR_TARS;

/** Ce que `delegate_task` rend d'une tache finie, et ce qu'il dit d'une tache qui ne l'est pas (mcp-orchestrator/src/tools/agents.ts). */
const DELEGUE_FINIE = /^([\s\S]*)\n---\n[^\n]*\btask [\w-]+/;
const DELEGUE_EN_COURS = /(?:^|\n)Task (?:\S+ is (?:still running|queued|going into)\b|\S+: )/;

/** Un resultat de `delegate_task` qui n'a aucune des formes connues : ni une reponse, ni une attente. */
const formesInconnues = (s: Session): string[] =>
  s.appels.filter((a) => estTars(a) && a.nom === 'delegate_task' && !a.echec && a.resultat !== undefined
    && !DELEGUE_FINIE.test(a.resultat) && !DELEGUE_EN_COURS.test(a.resultat))
    .map((a) => `resultat de delegate_task de forme inconnue (${a.id})`);

/**
 * Les reponses que `delegate_task` et `task_status` ont rendues pour cet agent, vides quand Tars dit qu'il n'y en a pas.
 * Une tache encore en cours, un appel en echec, la tache d'un autre agent ou un autre outil n'en rendent aucune.
 */
export function retoursDe(sessions: Session[], agent: string, depuis = 0): Retour[] {
  const out: Retour[] = [];
  for (const appel of sessions.flatMap((s) => s.appels)) {
    if (!estTars(appel) || appel.lateral || appel.echec || appel.resultat === undefined || appel.rang <= depuis) continue;
    if (appel.nom === 'delegate_task' && appel.args.id === agent) {
      const m = DELEGUE_FINIE.exec(appel.resultat);
      if (m) out.push({ appel, texte: m[1].trim() });
    }
    if (appel.nom === 'task_status') {
      const m = /(?:^|\n)Task \S+ on agent (\S+): completed\b[^\n]*(?:\n\n([\s\S]+))?$/.exec(appel.resultat);
      if (m && m[1] === agent) out.push({ appel, texte: (m[2] ?? '').trim() });
    }
  }
  return out;
}

const lignesDe = (s: string): string[] => s.split('\n').map((l) => l.trim()).filter(Boolean);

/** Ce que Tars a rendu finit par la reponse finale, ligne a ligne : le mot cite dans une phrase d'etape ne suffit pas. */
export function reponseRendue(rendu: string, finale: string): boolean {
  const f = lignesDe(finale);
  return f.length > 0 && lignesDe(rendu).slice(-f.length).join('\n') === f.join('\n');
}

/**
 * Les retours d'une tache finie qui ne sont la reponse finale d'aucun tour de cet ouvrier. Un seul suffit au rouge, meme
 * suivi du bon : un chef qui redemande avec `task_status` cachait le defaut du 20/12.
 */
export function retoursFaux(retours: Retour[], ouvrier: Session[]): Retour[] {
  const finales = toursDe(ouvrier, []).map((t) => t.reponse ?? '');
  return retours.filter((r) => !finales.some((f) => reponseRendue(r.texte, f)));
}

/** Des outils qui citent un fichier sans jamais l'ouvrir. */
const N_OUVRE_RIEN = /^(tool_?search|todo_?write|update_plan|task_?(create|update))$/i;

/** Les appels par lesquels un agent, ou un sous-agent a lui, a ouvert un de ces fichiers ou vu un de ces codes. */
export function lecturesDe(sessions: Session[], fichiers: string[], codes: string[]): Appel[] {
  return sessions.flatMap((s) => s.appels).filter((a) => {
    if (estTars(a)) return false;
    if (codes.some((c) => a.resultat?.includes(c))) return true;
    return !N_OUVRE_RIEN.test(a.nom) && fichiers.some((f) => a.brut.includes(f));
  });
}
