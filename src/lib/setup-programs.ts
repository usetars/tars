import { KEY_PROVIDERS } from '@/lib/key-providers';
import type { ProgramSignIn } from '@/types/electron';

/**
 * The programs of the assistant's Agents step (3.0.0; frames 1.28 to 1.66 of design/b/first-launch.pen), and the one state
 * each has. Every program is treated alike, Hermes included (the owner, 23/12): what is known of one is a ProgramFacts, the
 * same for all, and its words, its tone, its button and its page come from that alone.
 */
export type ProgramId =
  | 'claude' | 'codex' | 'antigravity' | 'qwen-code' | 'opencode' | 'kilo' | 'pi' | 'grok' | 'amp'
  | 'cursor' | 'copilot' | 'devin' | 'vibe' | 'hermes' | 'ollama' | 'keys';

export interface ProgramDef {
  id: ProgramId;
  /** Its row's first word, and its page's title. */
  word: string;
  /** The word beside it. */
  also: string;
  /** Under its page's title. */
  by: string;
  /** What its second step is called: how it gets an account or a key. */
  connect: string;
  /** Tars starts an agent on it: such a program, and no other, lets the step be passed (canContinue). */
  starts: boolean;
  /** The command asked for its version, for one the detection of the CLIs does not look for. */
  command?: string;
}

/** The order of the frames: no program is put forward. */
export const PROGRAMS: readonly ProgramDef[] = [
  { id: 'claude', word: 'claude', also: 'Claude Code', by: 'Claude Code · Anthropic', connect: 'Sign in', starts: true },
  { id: 'codex', word: 'codex', also: 'Codex', by: 'Codex · OpenAI', connect: 'Sign in', starts: true },
  { id: 'antigravity', word: 'Antigravity', also: 'agy · Google', by: 'agy · Google', connect: 'Sign in with Google', starts: true },
  { id: 'qwen-code', word: 'qwen-code', also: 'Qwen Code', by: 'Qwen Code · Alibaba', connect: 'Sign in', starts: true },
  { id: 'opencode', word: 'opencode', also: 'OpenCode', by: 'OpenCode · sst', connect: 'Sign in', starts: true },
  { id: 'kilo', word: 'kilo', also: 'Kilo', by: 'Kilo', connect: 'Sign in', starts: true },
  { id: 'pi', word: 'pi', also: 'Pi', by: 'Pi · its provider keys', connect: 'A provider key', starts: true },
  { id: 'grok', word: 'grok', also: 'Grok', by: 'Grok · xAI', connect: 'A key', starts: true },
  { id: 'amp', word: 'amp', also: 'Amp', by: 'Amp · Sourcegraph', connect: 'Sign in', starts: true },
  { id: 'cursor', word: 'Cursor', also: 'cursor-agent', by: '', connect: '', starts: false, command: 'cursor-agent' },
  { id: 'copilot', word: 'GitHub Copilot', also: 'copilot', by: '', connect: '', starts: false, command: 'copilot' },
  { id: 'devin', word: 'Devin', also: 'devin', by: '', connect: '', starts: false, command: 'devin' },
  { id: 'vibe', word: 'Mistral Vibe', also: 'vibe', by: '', connect: '', starts: false, command: 'vibe' },
  { id: 'hermes', word: 'Hermes', also: 'Hermes Agent', by: 'Hermes Agent', connect: 'Sign in', starts: false, command: 'hermes' },
  { id: 'ollama', word: 'Ollama', also: 'local models · on claude', by: 'local models', connect: '', starts: true, command: 'ollama' },
  // The hosted ones, and Custom: a server of one's own.
  { id: 'keys', word: 'API keys', also: `${KEY_PROVIDERS.length + 1} providers · on claude`, by: `${KEY_PROVIDERS.length + 1} providers`, connect: '', starts: true },
];

/** Each program, and each provider for one. */
export const TOTAL = PROGRAMS.length - 1 + KEY_PROVIDERS.length + 1;

/** What is known of a program on this computer. */
export interface ProgramFacts {
  /** null: still looked for. */
  found: boolean | null;
  version: string | null;
  /** Signed in, or with a key: null when Tars cannot tell. */
  connected: boolean | null;
  /** Its sign-in is being asked. */
  asking?: boolean;
  /** Its plan, or whose key. */
  who?: string;
  /** What it lacks, when that is neither the program nor a sign-in. */
  lack?: string;
  /** Why its sign-in could not be asked. */
  error?: string;
}

export type ProgramKind = 'checking' | 'ready' | 'installed' | 'to-install' | 'to-connect' | 'progress' | 'refused';

/** One program's state. `progress` and `refused` are also what an install under way, or one that failed, says. */
export interface ProgramState {
  kind: ProgramKind;
  version?: string;
  detail?: string;
}

export function programState(f: ProgramFacts): ProgramState {
  if (f.found === null) return { kind: 'checking' };
  if (!f.found) return { kind: 'to-install', detail: f.lack };
  const version = f.version ?? undefined;
  if (f.asking) return { kind: 'checking' };
  if (f.connected) return { kind: 'ready', version, detail: f.who };
  if (f.error) return { kind: 'refused', version, detail: f.error };
  if (f.connected === false) return { kind: 'to-connect', version, detail: f.lack };
  return { kind: 'installed', version };
}

export function stateWord({ kind, version, detail }: ProgramState): string {
  switch (kind) {
    case 'checking': return 'checking';
    case 'ready': return ['ready', version, detail].filter(Boolean).join(' · ');
    case 'installed': return ['installed', version].filter(Boolean).join(' · ');
    case 'to-install': return detail ?? 'not installed';
    case 'to-connect': return detail ?? 'not signed in';
    case 'progress': return detail ?? 'installing';
    case 'refused': return detail ?? 'refused';
  }
}

const TONES = {
  checking: 'idle', ready: 'running', installed: 'idle', 'to-install': 'idle', 'to-connect': 'waiting', progress: 'info', refused: 'error',
} as const;

export const stateTone = ({ kind }: Pick<ProgramState, 'kind'>) => TONES[kind];

/** What main says of a program's sign-in (electronAPI.programs), as its facts: no word yet, and it is being asked. */
export function signInFacts(is: ProgramSignIn | undefined): Pick<ProgramFacts, 'connected' | 'asking' | 'who'> {
  if (!is) return { connected: null, asking: true };
  if (is.state === 'ready') return { connected: true, who: is.plan ?? (is.by === 'key' ? 'key set' : undefined) };
  return { connected: is.state === 'not-signed-in' ? false : null };
}

/** Hermes, on this computer or another: signed in, or one that asks for no sign-in and gave its version. */
export function hermesFacts({ installed, version, session, sessionVersion }: {
  installed: boolean | null; version: string | null; session: 'none' | 'signed-in' | 'signed-out' | 'unreachable'; sessionVersion?: string;
}): ProgramFacts {
  const connected = session === 'signed-in' || (session === 'none' && !!sessionVersion) ? true : session === 'signed-out' ? false : null;
  return { found: connected === null ? installed : true, version: sessionVersion ?? version, connected };
}

const NO_CLAUDE = 'claude is not installed';

/** Ollama's models run on the claude program, whose own sign-in they do not need. */
export function ollamaFacts({ installed, version, running, claude, models }: {
  installed: boolean | null; version: string | null; running: boolean | null; claude: boolean | null;
  /** How many models an agent could run on it has; absent when it did not say. */
  models?: number;
}): ProgramFacts {
  if (running === null || (running && claude === null) || (!running && installed === null)) return { found: null, version: null, connected: null };
  if (running && !claude) return { found: false, version, connected: null, lack: NO_CLAUDE };
  if (running && models === 0) return { found: true, version, connected: false, lack: 'no model' };
  return { found: running || !!installed, version, connected: running, lack: running || !installed ? undefined : 'not running' };
}

/** The providers' keys, which run on the claude program, and a server of one's own, which runs under other ones too. */
export function keysFacts({ named, server, claude, needs }: {
  /** The providers whose key is set. */
  named: readonly string[];
  /** One of the user's own servers can be used by a program installed here. */
  server: boolean;
  claude: boolean | null;
  /** One of those servers is there, and nothing here uses it: which programs would (programsForServer). */
  needs?: string;
}): ProgramFacts {
  const usable = [...(claude ? named : []), ...(server ? ['Custom'] : [])];
  if (usable.length) return { found: true, version: null, connected: true, who: usable.join(', ') };
  if (needs) return { found: claude === null ? null : false, version: null, connected: null, lack: needs };
  if (!named.length) return { found: true, version: null, connected: false, lack: 'no key' };
  return { found: claude === null ? null : false, version: null, connected: null, lack: NO_CLAUDE };
}

type States = Readonly<Record<ProgramId, ProgramState>>;

/** Ready, or installed with nothing that says it cannot work: Tars cannot ask most programs whether they are signed in. */
export const usable = (s: ProgramState) => s.kind === 'ready' || s.kind === 'installed';

/** Any one program Tars starts is enough. */
export const canContinue = (states: States): boolean => PROGRAMS.some(p => p.starts && usable(states[p.id]));

/** What the page says while the programs are looked for and none is usable yet. */
export const lookingLine = (states: States): string | null =>
  !canContinue(states) && PROGRAMS.some(p => p.starts && states[p.id].kind === 'checking') ? 'Looking for your agents' : null;

/** Why the step cannot be passed yet, for the greyed button's tooltip; null once it can. */
export const blockedLine = (states: States): string | null =>
  canContinue(states) ? null : lookingLine(states) ?? 'One ready agent is enough to continue';

/** `keysSet`: the providers with a key, one each, a server of one's own for one. */
export function readyCount(states: States, keysSet: number): string {
  const ready = PROGRAMS.filter(p => p.id !== 'keys' && states[p.id].kind === 'ready').length;
  return `${ready + (states.keys.kind === 'ready' ? keysSet : 0)} of ${TOTAL} ready`;
}

/** The programs to work with: the ones ready, and the ones installed that Tars starts. */
export const readyNames = (states: States): string =>
  PROGRAMS.filter(p => states[p.id].kind === 'ready' || (p.starts && usable(states[p.id]))).map(p => p.word).join(', ');

/** The first run's own step, for a Tars whose every agent was removed: the same rule, in one line. */
export function agentStep(states: States): { done: boolean; word: string; tone: 'running' | 'waiting' | 'idle'; open: boolean } {
  if (canContinue(states)) return { done: true, word: readyNames(states), tone: 'running', open: false };
  const looking = lookingLine(states) !== null;
  return { done: false, word: looking ? 'checking' : 'none ready', tone: looking ? 'idle' : 'waiting', open: !looking };
}

/** Whether a program has a page of its own: not one Tars cannot start, Hermes apart, whose sign-in Tars reads. */
const hasPage = (id: ProgramId) => id === 'hermes' || PROGRAMS.some(p => p.id === id && p.starts);

/** The button of a program's row, which opens its page. One not installed has none until Tars can install it. */
export function programAction(id: ProgramId, state: ProgramState): 'Details' | 'Sign in' | 'Add a key' | null {
  if (!hasPage(id)) return null;
  if (id === 'keys') return 'Add a key';
  if (state.kind === 'to-connect') return id === 'ollama' ? 'Details' : 'Sign in';
  return usable(state) || state.kind === 'refused' ? 'Details' : null;
}

export interface ProgramStep {
  title: string;
  mark: 'done' | 'now' | 'later' | 'refused';
  text: string;
  /** At the right of its title. */
  aside?: string;
}

/** A program's page: what it needs, one step after the other. The reply that proves it (3, Check) waits for an engine. */
export function programSteps(id: ProgramId, f: ProgramFacts): ProgramStep[] {
  const state = programState(f);
  const word = stateWord(state);
  if (id === 'ollama') {
    const noClaude = f.lack === NO_CLAUDE;
    return [
      { title: 'claude', mark: noClaude ? 'now' : 'done', text: noClaude ? NO_CLAUDE : '' },
      { title: 'Ollama', mark: noClaude ? 'later' : state.kind === 'ready' ? 'done' : 'now', text: noClaude ? '' : state.kind === 'ready' ? f.version ?? '' : word },
    ];
  }
  const connect = PROGRAMS.find(p => p.id === id)?.connect ?? 'Sign in';
  if (!f.found) return [{ title: 'Install', mark: 'now', text: word }, { title: connect, mark: 'later', text: '' }];
  const second: Omit<ProgramStep, 'title'> =
    state.kind === 'ready' ? { mark: 'done', text: f.who ?? 'signed in' }
      : state.kind === 'refused' ? { mark: 'refused', text: word }
        : state.kind === 'installed' ? { mark: 'now', text: '', aside: 'sign-in unknown' }
          : { mark: 'now', text: word };
  return [{ title: 'Install', mark: 'done', text: f.version ?? 'installed' }, { title: connect, ...second }];
}
