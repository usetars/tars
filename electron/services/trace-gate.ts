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
 *   owner can turn it off, warned that the providers' terms may forbid training on their outputs.
 * No project, agent or harness and model pair decides any more: their settings stay on disk, read only to carry an
 * earlier setup over to the switch (traces-runtime.ts traceSettingsOf).
 */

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
}

/** Why, as a stable code the window reads (its own words for each), beside the reason in English. */
export type TraceCode = 'traced' | 'recording-off' | 'no-endpoint' | 'endpoint-not-approved' | 'closed-model';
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

/** Whether this session is traced, and the condition that decided it. */
export function traceDecision(input: TraceGateInput): TraceDecision {
  if (input.recording !== true) return { traced: false, code: 'recording-off', reason: 'recording sessions is off (Settings)' };
  if (!input.endpoint) return { traced: false, code: 'no-endpoint', reason: 'not on an inference endpoint' };
  if (!input.endpoint.approved) return { traced: false, code: 'endpoint-not-approved', reason: 'the endpoint is not approved' };
  if (input.excludeClosedModels !== false && closedModel(input.model ?? '')) return { traced: false, code: 'closed-model', reason: 'closed models are left out of traces (Settings)' };
  return { traced: true, code: 'traced', reason: 'traced' };
}

/** The models one request named and was served by, as the endpoint proxy reads them from its bodies. */
export interface RequestModels { asked?: string; served?: string }

/**
 * Whether one request of a traced session is recorded: each model it asked for and was served by, through the
 * session's own rules (traceDecision), the closed models included. A request with no served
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
