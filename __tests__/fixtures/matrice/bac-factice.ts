/**
 * A sandbox home as the live matrix leaves one, for its unit tests: `.tars/agents.json` and one session file per agent,
 * in the format of codex, claude or qwen, as read in the runs of 20/12 (qa-matrice's report). No CLI is started.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type CliFactice = 'codex' | 'claude' | 'qwen-code';

export type Pas = { /** When it happened, epoch ms; else one second after the line before. */ a?: number } & (
  | { recoit: string; enCours?: boolean }
  | { dit: string }
  /** `serveur` absent: a tool of the CLI's own. `rend` absent: the call has no result yet. */
  | { appelle: string; serveur?: string; args: Record<string, unknown>; rend?: string; echec?: boolean }
);

export const ORCHESTRATEUR = 'claude-mgr-orchestrator';

export const enveloppeDe = (nom: string, id: string, tache = 't-1a2b3c4d') => `Message from agent "${nom}" ("${id}"), task ${tache}: \n`;
/** What delegate_task returns once the task has ended (mcp-orchestrator/src/tools/agents.ts, runText). */
export const rendu = (texte: string, tache = '6011054d-6d66-435f-8f13-11c5f3410a20') => `${texte}\n\n---\nended: end_turn | 59759 tokens | task ${tache}`;
/** What task_status returns (taskText), its tokens and its cost on its first line. */
export const statut = (agent: string, texte: string, issue = 'completed (end_turn)') =>
  `Task 6011054d-6d66-435f-8f13-11c5f3410a20 on agent ${agent}: ${issue}. 120 tokens (100 input, 20 output) | cost unknown\n\n${texte}`;

export function nouveauBac(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'matrice-factice-'));
}

export function ecrireAgents(home: string, sessions: Record<string, string | undefined>): void {
  fs.mkdirSync(path.join(home, '.tars'), { recursive: true });
  const agents = Object.entries(sessions).map(([id, s]) => ({ id, ...(s ? { currentSessionId: s, resumableSessionId: s } : {}) }));
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify({ version: 3, agents }));
}

let horloge = Date.UTC(2026, 11, 22, 10, 0, 0);
let suite = 0;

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

const DOSSIERS: Record<CliFactice, string[]> = {
  codex: ['.codex', 'sessions', '2026', '12', '22'], claude: ['.claude', 'projects', '-bac'], 'qwen-code': ['.qwen', 'projects', '-bac', 'chats'],
};

/** Writes one session. Its file is numbered, never named after the session: nothing may be read from a file's name. */
export function ecrireSession(home: string, cli: CliFactice, session: string, pas: Pas[], fichier = `s${++suite}`): string {
  const ts = (p?: Pas) => new Date(p?.a ?? (horloge += 1000)).toISOString();
  const lignes = { codex: lignesCodex, claude: lignesClaude, 'qwen-code': lignesQwen }[cli](session, pas, ts);
  const dir = path.join(home, ...DOSSIERS[cli]);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${fichier}.jsonl`);
  fs.writeFileSync(file, `${lignes.map((j) => JSON.stringify(j)).join('\n')}\n`);
  return file;
}

/** Where an agent of a Scene has its session. */
export const fichierDe = (home: string, agent: AgentFactice): string => path.join(home, ...DOSSIERS[agent.provider as CliFactice], `f-${agent.id}.jsonl`);

/** A line that is no JSON, inside a session: not the half line a CLI may be writing at its end. */
export function abimer(fichier: string): void {
  const [premiere, ...suivantes] = fs.readFileSync(fichier, 'utf8').split('\n');
  fs.writeFileSync(fichier, [premiere, '{"type":"response_item","payl', ...suivantes].join('\n'));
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

export type AgentFactice = { id: string; name: string; provider: string };

/** What each agent of a fake run did, added to as the run goes and written out as their CLIs' sessions. */
export class Scene {
  private agents = new Map<string, { cli: CliFactice; pas: Pas[] }>();

  constructor(private home: string) {}

  fait(agent: AgentFactice, pas: Pas[]): void {
    const connu = this.agents.get(agent.id) ?? { cli: agent.provider as CliFactice, pas: [] };
    connu.pas.push(...pas);
    this.agents.set(agent.id, connu);
    for (const [id, a] of this.agents) ecrireSession(this.home, a.cli, `sess-${id}`, a.pas, `f-${id}`);
    ecrireAgents(this.home, Object.fromEntries([...this.agents.keys()].map((id) => [id, `sess-${id}`])));
  }

  /** What such an agent's screen shows: everything said in its terminal. */
  ecran(id: string): string {
    return (this.agents.get(id)?.pas ?? []).map((p) => ('recoit' in p ? p.recoit : 'dit' in p ? p.dit : p.rend ?? '')).join('\n');
  }
}
