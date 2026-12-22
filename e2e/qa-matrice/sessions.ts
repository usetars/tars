/**
 * Ce que les CLI du bac ont vraiment fait, lu dans leurs propres sessions : chaque message, chaque appel d'outil avec
 * son resultat, et l'agent a qui la session appartient. Les lignes de la matrice jugent la-dessus, jamais sur un ecran :
 * un ecran porte aussi la consigne, donc le mot attendu, meme quand la reponse n'est pas revenue (run du 20/12).
 *
 * - Une session est lue par sa structure (codex, claude, qwen, pi), jamais par le nom de son fichier ; celles d'opencode et
 *   de kilo, son derive, dans leur base SQLite.
 * - Elle appartient a l'agent que `.tars/agents.json` lui donne (`currentSessionId`, `resumableSessionId`). Une session
 *   que deux agents reclament n'est a personne. Tars ne connait pas les sessions d'opencode : la leur va a l'agent
 *   opencode du meme dossier dont le banc a ecrit le premier message (`noterEnvoi`). Un sous-agent suit sa mere.
 *   Tars donne a chaque agent pi un dossier de sessions a lui : tout ce qui s'y trouve est a cet agent.
 * - Un appel et son resultat vont ensemble par leur identifiant.
 * - Ce qui n'a pas pu etre lu est note (`Bac.anomalies`), avec la cause et le fichier : une ligne jugee la-dessus est
 *   « illisible », jamais verte ni rouge.
 *
 * Tests : __tests__/e2e-matrice-sessions.test.ts. Aucun import de Playwright ici.
 */
import * as fs from 'fs';
import * as path from 'path';

export const CLIS_LUES = ['claude', 'codex', 'qwen-code', 'opencode', 'kilo', 'pi'] as const;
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
  /** D'une base SQLite, ou plusieurs sessions ont un seul fichier : ses lignes en JSONL, son dossier, sa mere, sa naissance. */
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

const lirePi = (l: Lecture, j: Json): void => {
  if (j.type !== 'message') return;
  const m = objet(j.message);
  l.porteuses++;
  if (!['system', 'user', 'assistant', 'toolResult'].includes(chaine(m.role))) return;
  l.connues++;
  if (m.role === 'user') l.texte('utilisateur', texteDe(m.content));
  if (m.role === 'toolResult') l.resultat(chaine(m.toolCallId), texteDe(m.content), m.isError === true);
  if (m.role !== 'assistant') return;
  for (const brut of liste(m.content)) {
    const b = objet(brut);
    if (b.type === 'text') l.texte('assistant', chaine(b.text));
    if (b.type !== 'toolCall') continue;
    l.appel(chaine(b.id), chaine(b.name), b.arguments);
    // pi peut appeler un outil de Tars depuis un outil a lui : ce que Tars a rendu n'est alors plus lisible a part.
    const a = l.appels[l.appels.length - 1];
    if (a.serveur !== SERVEUR_TARS && /\b(delegate_task|task_status|send_message)\b/.test(a.brut)) l.anomalies.push(`outil de Tars cite dans un appel de ${a.nom} (${a.id})`);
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
const RACINES: Partial<Record<CliLue, string[]>> = { codex: ['.codex', 'sessions'], claude: ['.claude', 'projects'], 'qwen-code': ['.qwen', 'projects'], pi: ['.tars', 'pi', 'sessions'] };

/** Tous les fichiers de session du bac, lisibles ou non, hors des bases SQLite. */
export function fichiersDeSession(home: string): { fichier: string; cli: CliLue }[] {
  const out: { fichier: string; cli: CliLue }[] = [];
  const walk = (dir: string, cli: CliLue) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, cli);
      else if (ent.name.endsWith('.jsonl')) out.push({ fichier: full, cli });
    }
  };
  for (const cli of CLIS_LUES) { const racine = RACINES[cli]; if (racine) walk(path.join(home, ...racine), cli); }
  return out;
}

/** Toutes les sessions des CLI du bac. */
export const lireSessions = (home: string): Session[] => [
  ...fichiersDeSession(home).map(({ fichier, cli }) => lireFichier(fichier, cli)).filter((s): s is Session => !!s),
  ...CLIS_LUES.flatMap((cli) => {
    const base = BASES[cli] && path.join(home, ...BASES[cli]);
    return base && fs.existsSync(base) ? lireBase(base, cli) : [];
  }),
];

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

/** L'agent d'une session d'opencode : un agent opencode de son dossier, a qui le banc a ecrit son premier message en dernier avant elle. */
const agentParEnvoi = (s: Session, agents: Json[], envois: Envoi[]): string | undefined => {
  const premier = plie(s.textes.find((t) => t.qui === 'utilisateur')?.texte ?? '');
  if (!premier || s.creee === undefined) return undefined;
  const siens = agents.filter((a) => a.provider === s.cli && reel(chaine(a.projectPath)) === reel(s.dossier ?? '')).map((a) => chaine(a.id));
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
    return agentDe.get(s.id) ?? (s.cli === 'opencode' ? agentParEnvoi(s, (agents ?? []).map(objet), envois) : undefined);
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
