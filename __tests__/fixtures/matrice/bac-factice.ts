/**
 * A sandbox home as the live matrix leaves one, for its unit tests: `.tars/agents.json` and one session file per agent,
 * in the format of codex, claude or qwen, as read in the runs of 20/12 (qa-matrice's report), or one SQLite base for all
 * those of opencode, and of kilo, its fork (the columns and the parts that opencode 1.19.6 writes),
 * or a file in the agent's own folder for pi (the lines pi 1.5.2 writes), or a transcript and a base beside it for grok
 * 2.0.21, or the full transcript of a conversation for agy 1.5.27 (Antigravity). No CLI is started.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type CliFactice = 'codex' | 'claude' | 'qwen-code' | 'opencode' | 'kilo' | 'pi' | 'grok' | 'antigravity';
/** Those whose sessions are rows of a base. */
export const EN_BASE: readonly CliFactice[] = ['opencode', 'kilo'];

export type Pas = { /** When it happened, epoch ms; else one second after the line before. */ a?: number } & (
  | { recoit: string; enCours?: boolean }
  | { dit: string }
  /** `serveur` absent: a tool of the CLI's own. `rend` absent: the call has no result yet. */
  | { appelle: string; serveur?: string; args: Record<string, unknown>; rend?: string; echec?: boolean; /** pi: its result in several texts. */ parts?: string[] }
);

export const ORCHESTRATEUR = 'claude-mgr-orchestrator';

export const enveloppeDe = (nom: string, id: string, tache = 't-1a2b3c4d') => `Message from agent "${nom}" ("${id}"), task ${tache}: \n`;
/** What Tars adds to the first message of a session it opens (agent-routes.ts), as read in the runs of 23/12. */
export const presentation = (id: string, nom = id): string => `\n\nMessage from Tars: \n[Tars: you are agent "${nom}" (id ${id}), worker of project /bac.]\n\n## Working rules\n- ...`;
/** What delegate_task returns once the task has ended (mcp-orchestrator/src/tools/agents.ts, runText). */
export const rendu = (texte: string, tache = '6011054d-6d66-435f-8f13-11c5f3410a20') => `${texte}\n\n---\nended: end_turn | 59759 tokens | task ${tache}`;
/** What task_status returns (taskText), its tokens and its cost on its first line. */
export const statut = (agent: string, texte: string, issue = 'completed (end_turn)') =>
  `Task 6011054d-6d66-435f-8f13-11c5f3410a20 on agent ${agent}: ${issue}. 120 tokens (100 input, 20 output) | cost unknown\n\n${texte}`;

export function nouveauBac(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'matrice-factice-'));
}

/** `details`: what else agents.json says of an agent. */
export function ecrireAgents(home: string, sessions: Record<string, string | undefined>, details: Record<string, Record<string, unknown>> = {}): void {
  fs.mkdirSync(path.join(home, '.tars'), { recursive: true });
  const agents = Object.entries(sessions).map(([id, s]) => ({ id, ...details[id], ...(s ? { currentSessionId: s, resumableSessionId: s } : {}) }));
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify({ version: 3, agents }));
}

let horloge = Date.UTC(2026, 11, 22, 10, 0, 0);
let suite = 0;
/** The fake clock, moved on: by a second when the bench types something. The only one, or a session seems older than what opened it. */
export const instantSuivant = (apres = 1000): number => (horloge += apres);

const lignesCodex = (session: string, pas: Pas[], ts: (p?: Pas) => string): unknown[] => {
  let courant: Pas | undefined;
  const out: unknown[] = [{ timestamp: ts(), type: 'session_meta', payload: { id: session, session_id: session, source: 'cli' } }];
  const item = (payload: unknown) => out.push({ timestamp: ts(courant), type: 'response_item', payload });
  for (const p of pas) {
    courant = p;
    if ('recoit' in p) item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: p.recoit }] });
    else if ('dit' in p) item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: p.dit }] });
    else {
      const call_id = `call_${++suite}`;
      const espace = p.serveur ? { namespace: `mcp__${p.serveur.replace(/-/g, '_')}` } : {};
      item({ type: 'function_call', name: p.appelle, ...espace, arguments: JSON.stringify(p.args), call_id });
      if (p.rend === undefined) continue;
      if (p.serveur) {
        out.push({ timestamp: ts(courant), type: 'event_msg', payload: { type: 'item_completed', item: {
          type: 'McpToolCall', id: call_id, server: p.serveur, tool: p.appelle, arguments: p.args,
          result: { content: [{ type: 'text', text: p.rend }], isError: p.echec === true },
        } } });
        item({ type: 'function_call_output', call_id, output: [{ type: 'input_text', text: 'Wall time: 4.0229 seconds\nOutput:' }, { type: 'input_text', text: p.rend }] });
      } else item({ type: 'function_call_output', call_id, output: `Process exited with code 0\nOutput:\n${p.rend}` });
    }
  }
  return out;
};

const lignesClaude = (session: string, pas: Pas[], ts: (p?: Pas) => string): unknown[] => {
  let courant: Pas | undefined;
  const out: unknown[] = [{ type: 'mode', mode: 'normal', sessionId: session }];
  const l = (type: string, reste: Record<string, unknown>) => out.push({ type, isSidechain: false, sessionId: session, timestamp: ts(courant), ...reste });
  for (const p of pas) {
    courant = p;
    if ('recoit' in p) {
      if (p.enCours) l('attachment', { attachment: { type: 'queued_command', prompt: p.recoit } });
      else l('user', { message: { role: 'user', content: p.recoit } });
    } else if ('dit' in p) l('assistant', { message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: p.dit }] } });
    else {
      const id = `toolu_${++suite}`;
      const name = p.serveur ? `mcp__${p.serveur}__${p.appelle}` : p.appelle;
      l('assistant', { message: { role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id, name, input: p.args }] } });
      if (p.rend !== undefined) l('user', { message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: p.rend }], ...(p.echec ? { is_error: true } : {}) }] } });
    }
  }
  return out;
};

const lignesQwen = (session: string, pas: Pas[], ts: (p?: Pas) => string): unknown[] => {
  let courant: Pas | undefined;
  const out: unknown[] = [];
  const l = (type: string, reste: Record<string, unknown>) => out.push({ type, sessionId: session, timestamp: ts(courant), ...reste });
  for (const p of pas) {
    courant = p;
    if ('recoit' in p) l('user', { ...(p.enCours ? { subtype: 'mid_turn_user_message' } : {}), message: { role: 'user', parts: [{ text: p.recoit }] } });
    else if ('dit' in p) l('assistant', { model: 'm', message: { role: 'model', parts: [{ text: p.dit }] } });
    else {
      const id = `call_${++suite}`;
      const functionCall = p.serveur
        ? { id, name: 'tool_call', args: { name: `mcp__${p.serveur}__${p.appelle}`, arguments: p.args } }
        : { id, name: p.appelle, args: p.args };
      l('assistant', { model: 'm', message: { role: 'model', parts: [{ functionCall }] } });
      if (p.rend !== undefined) l('tool_result', {
        message: { role: 'user', parts: [{ functionResponse: { id, name: functionCall.name, response: p.echec ? { error: p.rend } : { output: p.rend } } }] },
        toolCallResult: { callId: id, status: p.echec ? 'error' : 'success' },
      });
    }
  }
  return out;
};

type Base = { exec(sql: string): void; prepare(sql: string): { run(...p: unknown[]): unknown }; close(): void };
export const baseDe = (home: string, cli: string): string => path.join(home, '.local', 'share', cli, `${cli}.db`);
/** The base of opencode or of kilo, its tables made when it is new. */
export function ouvrir(home: string, cli: string): Base {
  fs.mkdirSync(path.dirname(baseDe(home, cli)), { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as unknown as { DatabaseSync: new (f: string) => Base };
  const db = new DatabaseSync(baseDe(home, cli));
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, time_created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);`);
  return db;
}

/** One session of a base, written again whole. */
export function ecrireEnBase(home: string, cli: CliFactice, session: string, pas: Pas[], o: { dossier?: string; mere?: string } = {}): string {
  const db = ouvrir(home, cli);
  for (const [table, colonne] of [['part', 'session_id'], ['message', 'session_id'], ['session', 'id']]) db.prepare(`DELETE FROM ${table} WHERE ${colonne} = ?`).run(session);
  const ordre = () => String(++suite).padStart(8, '0');
  const debut = pas[0]?.a ?? instantSuivant();
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?)').run(session, o.mere ?? null, o.dossier ?? home, debut);
  const message = (role: string, a: number, parts: unknown[]) => {
    const id = `msg_${ordre()}`;
    db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, session, a, JSON.stringify({ role, time: { created: a, completed: a } }));
    for (const p of parts) db.prepare('INSERT INTO part VALUES (?, ?, ?, ?, ?)').run(`prt_${ordre()}`, id, session, a, JSON.stringify(p));
  };
  for (const p of pas) {
    const a = p.a ?? instantSuivant();
    if ('recoit' in p) message('user', a, [{ type: 'text', text: p.recoit }, { type: 'text', synthetic: true, text: 'added by the CLI: MOT' }]);
    else if ('dit' in p) message('assistant', a, [{ type: 'step-start' }, { type: 'reasoning', text: 'MOT ?' }, { type: 'text', text: p.dit, time: { start: a, end: a } }, { type: 'step-finish', reason: 'stop' }]);
    else {
      const state = p.rend === undefined ? { status: 'running', input: p.args } : p.echec ? { status: 'error', input: p.args, error: p.rend } : { status: 'completed', input: p.args, output: p.rend };
      message('assistant', a, [{ type: 'tool', callID: `call_${++suite}`, tool: p.serveur ? `${p.serveur}_${p.appelle}` : p.appelle, state }]);
    }
  }
  db.close();
  return baseDe(home, cli);
}

const DOSSIERS: Partial<Record<CliFactice, string[]>> = {
  codex: ['.codex', 'sessions', '2026', '12', '22'], claude: ['.claude', 'projects', '-bac'], 'qwen-code': ['.qwen', 'projects', '-bac', 'chats'],
};

/** Writes one session. Its file is numbered, never named after the session: nothing may be read from a file's name. */
export function ecrireSession(home: string, cli: CliFactice, session: string, pas: Pas[], fichier = `s${++suite}`, dossier?: string): string {
  if (cli === 'grok') return ecrireGrok(home, session, pas);
  if (cli === 'antigravity') return ecrireAgy(home, session, pas);
  const racine = DOSSIERS[cli];
  if (!racine) return ecrireEnBase(home, cli, session, pas, { dossier });
  const ts = (p?: Pas) => new Date(p?.a ?? (horloge += 1000)).toISOString();
  const lignes = (cli === 'codex' ? lignesCodex : cli === 'claude' ? lignesClaude : lignesQwen)(session, pas, ts);
  const dir = path.join(home, ...racine);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${fichier}.jsonl`);
  fs.writeFileSync(file, `${lignes.map((j) => JSON.stringify(j)).join('\n')}\n`);
  return file;
}

/** A script of pi's `codemode`, and what it printed: `texts` as they are, or the results of the tools it called. */
export const script = (code: string, ...affiche: unknown[]): Pas => ({
  appelle: 'codemode', args: { code }, rend: '', parts: ['Script completed\nWall time 0.1 seconds\nOutput:\n', ...affiche.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))],
});
export const resultatMcp = (text: string, isError = false) => ({ content: [{ type: 'text', text }], isError });

/** One session of pi, in the folder Tars gives that agent. */
export function ecrirePi(home: string, agent: string, session: string, pas: Pas[], fichier = `s${++suite}`): string {
  const out: unknown[] = [{ type: 'session', version: 3, id: session, timestamp: new Date(instantSuivant()).toISOString(), cwd: home }];
  const l = (message: Record<string, unknown>, a: number) => out.push({ type: 'message', id: `m${++suite}`, timestamp: new Date(a).toISOString(), message });
  l({ role: 'system', content: '' }, instantSuivant());
  for (const p of pas) {
    const a = p.a ?? instantSuivant();
    if ('recoit' in p) l({ role: 'user', content: [{ type: 'text', text: p.recoit }] }, a);
    else if ('dit' in p) l({ role: 'assistant', content: [{ type: 'thinking', thinking: 'MOT ?' }, { type: 'text', text: p.dit }], stopReason: 'stop' }, a);
    else {
      const id = `call_${++suite}`;
      const name = p.serveur ? `${p.serveur}_${p.appelle}` : p.appelle;
      l({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: p.args }], stopReason: 'toolUse' }, a);
      if (p.rend !== undefined) l({ role: 'toolResult', toolCallId: id, toolName: name, content: (p.parts ?? [p.rend]).map((text) => ({ type: 'text', text })), isError: p.echec === true }, a);
    }
  }
  const dir = path.join(home, '.tars', 'pi', 'sessions', agent);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${fichier}.jsonl`);
  fs.writeFileSync(file, `${out.map((j) => JSON.stringify(j)).join('\n')}\n`);
  return file;
}

const deuxChiffres = (n: number) => String(n).padStart(2, '0');
const JOURS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MOIS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** The time grok writes above a message: to the minute, in the machine's own zone (UTC+4 here). */
export const heureGrok = (a: number): string => {
  const d = new Date(a + 4 * 3_600_000);
  const h = d.getUTCHours();
  return `<timestamp>${JOURS[d.getUTCDay()]}, ${MOIS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}, ${h % 12 || 12}:${deuxChiffres(d.getUTCMinutes())} ${h < 12 ? 'AM' : 'PM'} (UTC+4)</timestamp>`;
};

export const transcriptGrok = (home: string, session: string): string => path.join(home, '.grok', 'agent-host', 'projects', '-bac', 'agent-transcripts', session, `${session}.jsonl`);
export const baseGrok = (home: string, session: string): string => path.join(home, '.grok', 'agent-host', 'sessions', session, 'session.sqlite');
export const journalGrok = (home: string): string => path.join(home, '.grok', 'logs', 'unified.jsonl');

/** One session of grok: its transcript, which has no result and no exact time, the results in its base, the times in its log. */
export function ecrireGrok(home: string, session: string, pas: Pas[], fichier = transcriptGrok(home, session)): string {
  const lignes: unknown[] = [];
  const blobs: (string | Uint8Array)[] = [new Uint8Array([10, 3, 255, 0])];
  const journal: unknown[] = [];
  let tour = '';
  let dernier = 0;
  const evenement = (msg: string, a: number, turn_id: string) => journal.push({ ts: new Date(a).toISOString(), src: 'grok-pager', sid: session, msg, ctx: { turn_id } });
  const finir = () => { if (tour) evenement('agent-host live turn settled', dernier, tour); tour = ''; };
  const assistant = (content: unknown[]) => lignes.push({ role: 'assistant', message: { content } });
  for (const p of pas) {
    const a = p.a ?? instantSuivant();
    if ('recoit' in p) {
      if (!p.enCours) { finir(); tour = `turn-${++suite}`; evenement('agent-host live turn started', a, tour); }
      lignes.push({ role: 'user', message: { content: [{ type: 'text', text: `${heureGrok(a)}\n<user_query>\n${p.recoit}\n</user_query>` }] } });
    } else if ('dit' in p) assistant([{ type: 'text', text: p.dit }]);
    else {
      const id = `call-${++suite}`;
      assistant([{ type: 'text', text: 'I call a tool.' }, p.serveur
        ? { type: 'tool_use', id, name: 'CallDynamicTool', input: { namespace: p.serveur, toolName: p.appelle, arguments: p.args } }
        : { type: 'tool_use', id, name: p.appelle, input: p.args }]);
      if (p.rend !== undefined) blobs.push(JSON.stringify({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: p.appelle, result: p.echec ? `Error: ${p.rend}` : p.rend }] }));
    }
    dernier = a;
  }
  // An instruction whose answer is not written yet is a turn still open.
  if (pas.length && !('recoit' in pas[pas.length - 1])) finir();
  fs.mkdirSync(path.dirname(fichier), { recursive: true });
  fs.writeFileSync(fichier, lignes.map((j) => `${JSON.stringify(j)}\n`).join(''));
  const base = baseGrok(home, session);
  fs.mkdirSync(path.dirname(base), { recursive: true });
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as unknown as { DatabaseSync: new (f: string) => Base };
  const db = new DatabaseSync(base);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT PRIMARY KEY, value BLOB); DELETE FROM cursorDiskKV;');
  for (const [i, b] of blobs.entries()) db.prepare('INSERT INTO cursorDiskKV VALUES (?, ?)').run(`blob:${i}`, typeof b === 'string' ? new TextEncoder().encode(b) : b);
  db.close();
  fs.writeFileSync(path.join(path.dirname(base), 'usage.json'), JSON.stringify({ sessionId: session, session: { modelCalls: 1, primaryModelId: 'grok-de-test' } }));
  const log = journalGrok(home);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const autres = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l && !l.includes(`"${session}"`)) : [];
  fs.writeFileSync(log, [...autres, ...journal.map((j) => JSON.stringify(j))].map((l) => `${l}\n`).join(''));
  return fichier;
}

export const transcriptAgy = (home: string, session: string): string => path.join(home, '.gemini', 'antigravity-cli', 'brain', session, '.system_generated', 'logs', 'transcript_full.jsonl');

/** One conversation of agy: numbered steps, the result of a call being a step after it that does not name it. */
export function ecrireAgy(home: string, session: string, pas: Pas[]): string {
  const etapes: Record<string, unknown>[] = [];
  const etape = (a: number, source: string, type: string, reste: Record<string, unknown>) =>
    etapes.push({ step_index: etapes.length, source, type, status: 'DONE', created_at: new Date(a).toISOString(), ...reste });
  for (const p of pas) {
    const a = p.a ?? instantSuivant();
    if ('recoit' in p) {
      etape(a, 'USER_EXPLICIT', 'USER_INPUT', { content: `<USER_REQUEST>\n${p.recoit}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: MOT.\n</ADDITIONAL_METADATA>` });
      etape(a, 'SYSTEM', 'SYSTEM_MESSAGE', { content: 'added by the CLI: MOT' });
    } else if ('dit' in p) etape(a, 'MODEL', 'PLANNER_RESPONSE', { content: p.dit, model: 'gemini-de-test' });
    else {
      const appel = p.serveur ? { name: 'call_mcp_tool', args: { ServerName: p.serveur, ToolName: p.appelle, Arguments: p.args } } : { name: p.appelle, args: p.args };
      etape(a, 'MODEL', 'PLANNER_RESPONSE', { content: '', tool_calls: [appel], model: 'gemini-de-test' });
      const entete = `Created At: ${new Date(a).toISOString()}\nCompleted At: ${new Date(a).toISOString()}\nDuration: 12s\n`;
      if (p.rend === undefined) etape(a, 'MODEL', 'GENERIC', { status: 'RUNNING', content: '' });
      else etape(a, 'MODEL', 'GENERIC', p.echec ? { status: 'ERROR', content: `${entete}Encountered error in step execution: ${p.rend}` } : { content: `${entete}${p.rend}` });
    }
  }
  const file = transcriptAgy(home, session);
  fs.mkdirSync(path.join(path.dirname(file), 'chunks', 'transcript_full'), { recursive: true });
  const texte = etapes.map((j) => `${JSON.stringify(j)}\n`).join('');
  for (const f of [file, path.join(path.dirname(file), 'chunks', 'transcript_full', '00000000.jsonl'), path.join(path.dirname(file), 'transcript.jsonl')]) fs.writeFileSync(f, texte);
  return file;
}

/** Where an agent of a Scene has its session. */
export const fichierDe = (home: string, agent: AgentFactice): string => path.join(home, ...(DOSSIERS[agent.provider as CliFactice] ?? []), `f-${agent.id}.jsonl`);

/** A line that is no JSON, inside a session: not the half line a CLI may be writing at its end. */
export function abimer(fichier: string): void {
  const [premiere, ...suivantes] = fs.readFileSync(fichier, 'utf8').split('\n');
  fs.writeFileSync(fichier, [premiere, '{"type":"response_item","payl', ...suivantes].join('\n'));
}

/** Breaks the session a Scene wrote for this agent, wherever its CLI keeps it. */
export function abimerAgent(home: string, agent: AgentFactice): void {
  const session = `sess-${agent.id}`;
  const cli = agent.provider as CliFactice;
  if (EN_BASE.includes(cli)) {
    const db = ouvrir(home, cli);
    db.prepare('UPDATE part SET data = ? WHERE id = (SELECT MIN(id) FROM part WHERE session_id = ?)').run('{"type":"text","te', session);
    db.close();
  } else if (cli === 'pi') abimer(path.join(home, '.tars', 'pi', 'sessions', agent.id, `f-${agent.id}.jsonl`));
  else abimer(cli === 'grok' ? transcriptGrok(home, session) : cli === 'antigravity' ? transcriptAgy(home, session) : fichierDe(home, agent));
}

/**
 * The live run of 20/12 with Qwen Code (l5live-1), cut down to its messages and tool calls, replayed offline. What is not
 * as the run left it: its agents.json was not kept, so this one was rebuilt from its sessions, each given to the agent
 * its own messages name; the paths and the tools' schemas were replaced; one note of Tars was cut from a lead's message.
 */
export function poserRunQwen(home: string, change: (texte: string) => string = (t) => t): void {
  const source = path.resolve('__tests__', 'fixtures', 'matrice', 'qwen-l5live');
  fs.mkdirSync(path.join(home, '.tars'), { recursive: true });
  fs.copyFileSync(path.join(source, 'agents.json'), path.join(home, '.tars', 'agents.json'));
  const chats = path.join(home, '.qwen', 'projects', '-bac', 'chats');
  fs.mkdirSync(chats, { recursive: true });
  for (const f of ['chef', 'ouvrier', 'milieu', 'bas']) fs.writeFileSync(path.join(chats, `${f}.jsonl`), change(fs.readFileSync(path.join(source, `${f}.jsonl`), 'utf8')));
}

export type AgentFactice = { id: string; name: string; provider: string; project?: string };

/** What each agent of a fake run did, added to as the run goes and written out as their CLIs' sessions. */
export class Scene {
  private agents = new Map<string, { cli: CliFactice; pas: Pas[]; project?: string }>();

  constructor(private home: string) {}

  fait(agent: AgentFactice, pas: Pas[]): void {
    const connu = this.agents.get(agent.id) ?? { cli: agent.provider as CliFactice, pas: [], project: agent.project };
    const [premier, ...suite] = pas;
    const ouvre = agent.provider === 'opencode' && !connu.pas.length && 'recoit' in premier;
    connu.pas.push(ouvre ? { ...premier, recoit: `${premier.recoit}${presentation(agent.id, agent.name)}` } : premier, ...suite);
    this.agents.set(agent.id, connu);
    // A base keeps the sessions of all: only the one that moved is written again.
    for (const [id, a] of this.agents) {
      if (a.cli === 'pi') ecrirePi(this.home, id, `sess-${id}`, a.pas, `f-${id}`);
      else if (id === agent.id || !EN_BASE.includes(a.cli)) ecrireSession(this.home, a.cli, `sess-${id}`, a.pas, `f-${id}`, a.project);
    }
    // Tars never learns the session of an agent on opencode.
    ecrireAgents(
      this.home, Object.fromEntries([...this.agents].map(([id, a]) => [id, a.cli === 'opencode' ? undefined : `sess-${id}`])),
      Object.fromEntries([...this.agents].map(([id, a]) => [id, { provider: a.cli, projectPath: a.project }])),
    );
  }

  /** What such an agent's screen shows: everything said in its terminal. */
  ecran(id: string): string {
    return (this.agents.get(id)?.pas ?? []).map((p) => ('recoit' in p ? p.recoit : 'dit' in p ? p.dit : p.rend ?? '')).join('\n');
  }
}
