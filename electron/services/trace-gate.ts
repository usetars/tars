/**
 * Who is traced (native traces).
 *
 * Two switches, both the owner's, both global (the owner's order of 18/12: "pourquoi ça me propose les traces à cet
 * endroit?? Ça n'a aucun sens"): (1) record my agents' sessions on this computer (`AppSettings.traces.record`, off
 * until the owner turns it on), which this gate reads; (2) share them with Tars, which only the upload reads
 * (traces-runtime.ts uploadConsentAt). A session of an agent is kept as a trace only when all of these hold:
 * - recording is on;
 * - the agent runs on an inference endpoint, which the owner approved;
 * - with `excludeClosedModels` on, its default, the model is not a closed one (Claude, GPT, o-series, Gemini, Grok). The
 *   owner can turn it off, warned that the providers' terms may forbid training on their outputs;
 * - the owner's list of harness and model pairs (`AppSettings.traces.pairs`, in Advanced) is empty, which lets every
 *   one through, or holds this one.
 * No project and no agent decides any more: their settings stay on disk, read by nothing.
 */

export interface TracePair {
  /** A provider id of Tars (`codex`, `qwen-code`...), or `*`. */
  harness: string;
  /** A glob over the model id: `*` any run of characters, `?` one; nothing else is special. */
  models: string;
  note?: string;
}

export interface TraceGateInput {
  provider: string | undefined;
  model: string | undefined;
  /**
   * The agent's endpoint, when it runs on one. The owner's approval of its address turns its traces on (the owner's
   * ruling of 01/12): it has no trace setting of its own.
   */
  endpoint?: { approved: boolean };
  /** The owner's switch (1): record my agents' sessions on this computer. */
  recording: boolean;
  /** Leave closed models out (the default). */
  excludeClosedModels: boolean;
  /** The owner's list in Advanced: empty, every harness and model; else only the pairs it holds. */
  pairs: TracePair[];
}

/** Why, as a stable code the window reads (its own words for each), beside the reason in English. */
export type TraceCode = 'traced' | 'recording-off' | 'no-endpoint' | 'endpoint-not-approved' | 'closed-model' | 'not-on-list';
export type TraceDecision = { traced: boolean; code: TraceCode; reason: string };

/** Said beside the closed-model setting in the window. */
export const CLOSED_MODELS_WARNING = 'Claude, GPT, o-series, Gemini and Grok models, and a router\'s own choice, are left out of traces by default: their providers\' terms may forbid training on their outputs. Turn this off only if the terms of the models you trace allow it.';

/**
 * A closed model, read from each word of its id, split at `/`, `:`, `.` and `-` (`openai/gpt-5`, Bedrock's
 * `us.anthropic.claude-...`, `azure-gpt-5`): a word that is claude, gpt, chatgpt, codex, gemini, grok, or o and a digit,
 * alone or followed by digits. And a router's choice (`openrouter/auto`), whose model is not known before it answers.
 * So gemma, glm, deepseek or "solo" are not.
 */
export function closedModel(model: string | undefined): boolean {
  if (!model) return false;
  const words = model.toLowerCase().split(/[/:.-]/);
  if (words.includes('openrouter') && words.includes('auto')) return true;
  return words.some(word => /^(claude|gpt|chatgpt|codex|gemini|grok|o\d)(?=$|\d)/.test(word));
}

function globToRegExp(glob: string): RegExp {
  const body = glob.split('').map(c => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[\\^$.|+()[\]{}]/g, '\\$&'))).join('');
  return new RegExp(`^${body}$`, 'i');
}

/** Whether one entry of the list allows this harness on this model. */
export function pairAllows(pair: TracePair, harness: string, model: string): boolean {
  if (!pair || typeof pair.harness !== 'string' || typeof pair.models !== 'string') return false;
  return (pair.harness === '*' || pair.harness === harness) && globToRegExp(pair.models).test(model);
}

/** Whether this session is traced, and the condition that decided it. */
export function traceDecision(input: TraceGateInput): TraceDecision {
  if (input.recording !== true) return { traced: false, code: 'recording-off', reason: 'recording sessions is off (Settings)' };
  if (!input.endpoint) return { traced: false, code: 'no-endpoint', reason: 'not on an inference endpoint' };
  if (!input.endpoint.approved) return { traced: false, code: 'endpoint-not-approved', reason: 'the endpoint is not approved' };
  const model = input.model ?? '';
  if (input.excludeClosedModels !== false && closedModel(model)) return { traced: false, code: 'closed-model', reason: 'closed models are left out of traces (Settings)' };
  const pairs = input.pairs ?? [];
  if (pairs.length > 0 && !pairs.some(p => pairAllows(p, input.provider ?? '', model))) {
    return { traced: false, code: 'not-on-list', reason: 'this harness and model pair is not on the list' };
  }
  return { traced: true, code: 'traced', reason: 'traced' };
}

/** The models one request named and was served by, as the endpoint proxy reads them from its bodies. */
export interface RequestModels { asked?: string; served?: string }

/**
 * Whether one request of a traced session is recorded: each model it asked for and was served by, through the
 * session's own rules (traceDecision), the owner's list and the closed models included. A request with no served
 * model (an error, a cut stream) is judged by what it asked for (BAC-877).
 */
export function requestDecision(session: TraceGateInput, models: RequestModels): TraceDecision {
  for (const model of [models.asked, models.served]) {
    if (!model) continue;
    const d = traceDecision({ ...session, model });
    if (!d.traced) return d;
  }
  return traceDecision(session);
}

/** Whether a recorded session may be sent: its own gate, and every one of its requests by it. */
export function sessionRequestsTraced(session: TraceGateInput, requests: RequestModels[]): boolean {
  return traceDecision(session).traced && requests.every(r => requestDecision(session, r).traced);
}

/** What the owner's list says of a harness and a model, whatever else decides: the pairs, and closed models left out. */
export type ListRules = Pick<TraceGateInput, 'excludeClosedModels' | 'pairs'>;

/** The model of a recorded session the list leaves out now: its own, else one a request asked for or was served by. */
export function modelLeftOut(rules: ListRules, session: { harness: string; model: string; requests: RequestModels[] }): string | undefined {
  const out = (model: string | undefined): model is string => !!model
    && !traceDecision({ ...rules, provider: session.harness, model, recording: true, endpoint: { approved: true } }).traced;
  return out(session.model) ? session.model : session.requests.flatMap(r => [r.asked, r.served]).filter(out).sort()[0];
}
