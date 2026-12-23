/**
 * Dictation's built-in models as Settings shows them: the engine's contract, and what each state says and offers.
 *
 * The types and `dictationApi` stand in for the bridge's own until the engine brings `electronAPI.dictation`: then they
 * come from src/types/electron.d.ts, and this file keeps the words. Its failures are listed, and pinned, in
 * __tests__/lib/dictation.test.ts.
 */

export type DictationModelState =
  | { kind: 'absent' }
  | { kind: 'downloading'; received: number; total: number }
  /** Interrupted, and what came is kept: Download takes it up again. */
  | { kind: 'paused'; received: number; total: number }
  | { kind: 'verifying' }
  | { kind: 'installed' }
  | { kind: 'damaged'; why: string }
  /** The last attempt's refusal. It stays until the next action. */
  | { kind: 'failed'; reason: string };

export interface DictationModelView {
  id: string;
  name: string;
  /** The model's own language codes. */
  languages: readonly string[];
  license: string;
  attribution: string;
  sizeBytes: number;
  state: DictationModelState;
}

export type DictationAnswer = { ok: true } | { ok: false; reason: string };

export interface DictationApi {
  catalog: () => Promise<DictationModelView[]>;
  /** How far it is comes through onState. */
  download: (id: string) => Promise<DictationAnswer>;
  cancel: (id: string) => Promise<{ ok: boolean }>;
  remove: (id: string) => Promise<{ ok: boolean; sourceCleared?: true }>;
  repair: (id: string) => Promise<DictationAnswer>;
  onState: (cb: (said: { id: string; state: DictationModelState }) => void) => () => void;
}

/** Undefined where the engine has no dictation: Settings then offers no section for it. */
export const dictationApi = (): DictationApi | undefined =>
  typeof window === 'undefined' ? undefined : (window.electronAPI as { dictation?: DictationApi } | undefined)?.dictation;

const MB = 1e6;
const GB = 1e9;

/** A model's size in the decimal units its host gives: `670 MB`, `1.04 GB`. */
export const sizeWords = (bytes: number): string => (bytes < GB ? `${Math.floor(bytes / MB)} MB` : `${(bytes / GB).toFixed(2)} GB`);

/** `312 of 670 MB`: what came is said in the whole's unit, rounded down, so that only the end reads as the whole. */
function receivedWords(received: number, total: number): string {
  const whole = sizeWords(total);
  if (received >= total) return `${whole.split(' ')[0]} of ${whole}`;
  return `${total < GB ? Math.floor(received / MB) : (Math.floor(received / (GB / 100)) / 100).toFixed(2)} of ${whole}`;
}

const percentOf = (received: number, total: number): number => (total > 0 ? Math.min(100, Math.floor((100 * received) / total)) : 0);

/** The line under a model's name. */
export const modelFacts = ({ languages, sizeBytes, license }: DictationModelView): string =>
  `${languages.length} ${languages.length === 1 ? 'language' : 'languages'} · ${sizeWords(sizeBytes)} · ${license}`;

export type ModelAction = 'download' | 'resume' | 'retry' | 'cancel' | 'repair' | 'remove';

export interface ModelRow {
  /** Its state in a word, or null: nothing on this computer. */
  word: string | null;
  tone: 'idle' | 'busy' | 'error';
  progress: { percent: number; text: string } | null;
  /** What went wrong, in the engine's own words. */
  reason: string | null;
  actions: ModelAction[];
}

export function modelRow(state: DictationModelState): ModelRow {
  const row = (word: string | null, tone: ModelRow['tone'], actions: ModelAction[], more: Partial<ModelRow> = {}): ModelRow =>
    ({ word, tone, actions, progress: null, reason: null, ...more });
  switch (state.kind) {
    case 'absent': return row(null, 'idle', ['download']);
    case 'downloading':
    case 'paused': {
      const progress = { percent: percentOf(state.received, state.total), text: receivedWords(state.received, state.total) };
      return state.kind === 'downloading'
        ? row('downloading', 'busy', ['cancel'], { progress })
        : row(`paused at ${progress.percent}%`, 'idle', ['resume', 'cancel'], { progress });
    }
    case 'verifying': return row('verifying', 'busy', []);
    case 'installed': return row('installed', 'idle', ['remove']);
    case 'damaged': return row('damaged', 'error', ['repair', 'remove'], { reason: state.why });
    case 'failed': return row('download failed', 'error', ['retry'], { reason: state.reason });
  }
}
