/**
 * Ce que les CLI du bac ont vraiment fait, lu dans leurs propres sessions : chaque message, chaque appel d'outil avec
 * son resultat, et l'agent a qui la session appartient. Les lignes de la matrice jugent la-dessus, jamais sur un ecran :
 * un ecran porte aussi la consigne, donc le mot attendu, meme quand la reponse n'est pas revenue (run du 20/12).
 *
 * - Une session est lue par sa structure (codex, claude, qwen), jamais par le nom de son fichier.
 * - Elle appartient a l'agent que `.tars/agents.json` lui donne (`currentSessionId`, `resumableSessionId`). Une session
 *   que deux agents reclament n'est a personne.
 * - Un appel et son resultat vont ensemble par leur identifiant.
 *
 * Tests : __tests__/e2e-matrice-sessions.test.ts. Aucun import de Playwright ici.
 */
import * as fs from 'fs';
import * as path from 'path';

export const CLIS_LUES = ['claude', 'codex', 'qwen-code'] as const;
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

export type Session = { id: string; cli: CliLue; fichier: string; textes: Texte[]; appels: Appel[] };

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
  const m = /^mcp__(.+)__([^_].*)$/.exec(nom);
  return m ? { serveur: tirets(m[1]), nom: m[2] } : { serveur: '', nom };
};

class Lecture {
  textes: Texte[] = [];
  appels: Appel[] = [];
  private parId = new Map<string, Appel>();
  private place = 0;
  lateral = false;
  ts = NaN;

  rang(): number { return ++this.place; }

  texte(qui: Texte['qui'], texte: string, enCours = false): void {
    if (texte.trim()) this.textes.push({ rang: this.rang(), qui, texte, enCours, lateral: this.lateral, ts: this.ts });
  }

  appel(id: string, nom: string, arguments_: unknown, espace = ''): Appel {
    const connu = this.parId.get(id);
    if (connu) return connu;
    const a: Appel = { rang: this.rang(), id, ...nomEtServeur(nom, espace), ...argsDe(arguments_), lateral: this.lateral, echec: false };
    this.appels.push(a);
    if (id) this.parId.set(id, a);
    return a;
  }

  resultat(id: string, texte: string, echec: boolean): void {
    const a = this.parId.get(id);
    if (!a) return;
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
    l.appel(id, chaine(item.tool), item.arguments, `mcp__${chaine(item.server)}`);
    l.resultat(id, texteDe(r.content), r.isError === true);
    return;
  }
  if (j.type !== 'response_item') return;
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
  if (j.type === 'user' && j.isMeta === true) return;
  if (typeof m.content === 'string') { l.texte(j.type === 'user' ? 'utilisateur' : 'assistant', m.content); return; }
  for (const brut of liste(m.content)) {
    const b = objet(brut);
    if (b.type === 'text') l.texte(j.type === 'user' ? 'utilisateur' : 'assistant', chaine(b.text));
    if (b.type === 'tool_use') l.appel(chaine(b.id), chaine(b.name), b.input);
    if (b.type === 'tool_result') l.resultat(chaine(b.tool_use_id), texteDe(b.content), b.is_error === true);
  }
};

const lireFichier = (fichier: string): Session | undefined => {
  const l = new Lecture();
  let id = '';
  let cli: CliLue | undefined;
  for (const ligne of fs.readFileSync(fichier, 'utf8').split('\n')) {
    if (!ligne.trim()) continue;
    let j: Json;
    try { j = objet(JSON.parse(ligne)); } catch { continue; /* ligne en cours d'ecriture */ }
    if (j.type === 'session_meta') {
      cli = 'codex';
      const p = objet(j.payload);
      id = id || chaine(p.id) || chaine(p.session_id);
    }
    l.ts = Date.parse(chaine(j.timestamp));
    if (cli === 'codex') { lireCodex(l, j); continue; }
    l.lateral = j.isSidechain === true;
    id = chaine(j.sessionId) || id;
    if (j.type !== 'user' && j.type !== 'assistant' && j.type !== 'tool_result' && j.type !== 'attachment') continue;
    if (Array.isArray(objet(j.message).parts)) { cli = 'qwen-code'; lireQwen(l, j); }
    else { cli = cli ?? 'claude'; lireClaude(l, j); }
  }
  return cli && id ? { id, cli, fichier, textes: l.textes, appels: l.appels } : undefined;
};

/** Toutes les sessions des CLI du bac. */
export function lireSessions(home: string): Session[] {
  const out: Session[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.jsonl')) { const s = lireFichier(full); if (s) out.push(s); }
    }
  };
  for (const racine of [['.codex', 'sessions'], ['.claude', 'projects'], ['.qwen', 'projects']]) walk(path.join(home, ...racine));
  return out;
}

/** Les sessions de chaque agent, d'apres le seul `.tars/agents.json` du bac. */
export function sessionsParAgent(home: string): Map<string, Session[]> {
  const out = new Map<string, Session[]>();
  let lus: unknown;
  try { lus = JSON.parse(fs.readFileSync(path.join(home, '.tars', 'agents.json'), 'utf8')); } catch { return out; }
  const agentDe = new Map<string, string>();
  const disputees = new Set<string>();
  for (const brut of Array.isArray(lus) ? lus : liste(objet(lus).agents)) {
    const a = objet(brut);
    for (const s of new Set([chaine(a.currentSessionId), chaine(a.resumableSessionId)])) {
      if (!s) continue;
      if (agentDe.has(s)) disputees.add(s);
      agentDe.set(s, chaine(a.id));
    }
  }
  for (const s of lireSessions(home)) {
    const agent = disputees.has(s.id) ? undefined : agentDe.get(s.id);
    if (agent) out.set(agent, [...(out.get(agent) ?? []), s]);
  }
  return out;
}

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

/**
 * Les reponses que `delegate_task` et `task_status` ont rendues pour cet agent. Une tache encore en cours, un appel en
 * echec, la tache d'un autre agent ou un autre outil n'en rendent aucune.
 */
export function retoursDe(sessions: Session[], agent: string, depuis = 0): Retour[] {
  const out: Retour[] = [];
  for (const appel of sessions.flatMap((s) => s.appels)) {
    if (!estTars(appel) || appel.lateral || appel.echec || appel.resultat === undefined || appel.rang <= depuis) continue;
    if (appel.nom === 'delegate_task' && appel.args.id === agent) {
      const m = /^([\s\S]*)\n---\n[^\n]*\btask [\w-]+/.exec(appel.resultat);
      if (m) out.push({ appel, texte: m[1].trim() });
    }
    if (appel.nom === 'task_status') {
      const m = /(?:^|\n)Task \S+ on agent (\S+): completed\b[^\n]*\n\n([\s\S]+)$/.exec(appel.resultat);
      if (m && m[1] === agent) out.push({ appel, texte: m[2].trim() });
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
