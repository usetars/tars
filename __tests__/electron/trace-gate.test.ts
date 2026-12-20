import { describe, it, expect } from 'vitest';
import { traceDecision, closedModel, pairAllows, CLOSED_MODELS_WARNING, type TraceGateInput } from '../../electron/services/trace-gate';

/**
 * Who is traced (native traces). Traces are off by default and kept only for an
 * allowed pair: a harness on the owner's editable list, on a model of an approved endpoint the user marked as
 * allowing traces, with the project and the agent both opted in. The list ships empty: what is traced is the owner's
 * data, never a default of Tars's. A closed model (Claude, GPT, o-series, Gemini) is left out by default, a setting
 * the owner can change, warned that the providers' terms may forbid training on their outputs.
 *
 * How it fails, written before the code (19/11):
 * 1. An agent with no endpoint (its CLI's own provider, say Claude Code on Anthropic) is traced.
 * 2. With the default on, a closed model is traced because the list allows its harness with `*`: claude-*, gpt-*,
 *    o3, gemini-*, behind a vendor prefix (`openai/gpt-5`, `anthropic/claude-x`) too; with the owner's default
 *    turned off, a closed model on the list is still refused.
 * 3. An open model whose name only looks alike is refused: gemma, glm, qwen, mimo, "o" inside a word.
 * 4. The list does not ship empty: something is traced before the owner names it.
 * 5. An endpoint which is not approved is traced. Since the one switch (the owner's decision of 01/12): the owner's
 *    approval turns an endpoint's traces on, so an approved endpoint is refused for a stored `allowTraces: false`,
 *    which no longer decides anything, or a code `endpoint-disallows` is still given.
 * 6. Only one of the two switches (project, agent) is enough.
 * 7. A harness not on the list is traced; a list entry whose glob does not match the model still allows it.
 * 8. A glob is read as a regular expression (a `.` or `+` in a model id matches anything else).
 * 9. The reason says nothing, so the window cannot say why a session was not traced.
 *
 * Added before the code, 17/12 (BAC-906 line 14; the owner's rule of 18/11: nothing is recorded on Google's or xAI's
 * models, they are closed):
 * 10. An xAI Grok model served by an endpoint (`grok-4`, `xai/grok-code-fast-1`, `x-ai/grok-4.1-fast`) is traced
 *     with the default on, since grok is no closed family; or the warning the window shows does not name Grok; or an
 *     open model whose name only starts alike (`grokky-7b`) is refused.
 *
 * The two switches (the owner's order of 18/12, B4, the contract of the window's c3): the project's and the agent's
 * switches go, the owner's one recording switch replaces them, and the list of pairs moves to Advanced, where an empty
 * list lets every pair through. Cases 4, 6 and 7 say now, written before the code:
 * 4. Recording off (as it ships) is not enough to refuse: something is traced before the owner turns it on, a harness
 *    without an endpoint included.
 * 6. Recording on is not enough, beside the safety rules and the list: a project or an agent still decides.
 * 7. An empty list refuses a pair (it must let every one through), or a list that is not empty lets a pair through
 *    that it does not hold.
 */

const base: TraceGateInput = {
  provider: 'qwen-code', model: 'open-coder-1-q8',
  endpoint: { approved: true },
  recording: true, excludeClosedModels: true, pairs: [],
};

describe('trace gate', () => {
  it('traces an open harness on an open model of an approved endpoint, recording on', () => {
    expect(traceDecision(base)).toEqual({ traced: true, code: 'traced', reason: 'traced' });
  });

  it('1: no endpoint, no trace', () => {
    expect(traceDecision({ ...base, endpoint: undefined }).traced).toBe(false);
  });

  it('2: a closed model is left out by default, and only the owner\'s setting lets it in', () => {
    for (const model of ['claude-sonnet-5', 'anthropic/claude-x', 'gpt-5.1', 'openai/gpt-oss-120b', 'o3', 'o4-mini', 'gemini-3-pro', 'google/gemini-2.5-flash']) {
      expect(closedModel(model), model).toBe(true);
      expect(traceDecision({ ...base, model }).traced, model).toBe(false);
      expect(traceDecision({ ...base, model, excludeClosedModels: false }).traced, model).toBe(true);
      expect(traceDecision({ ...base, model, recording: false, excludeClosedModels: false }).traced, model).toBe(false);
    }
  });

  it('10: xAI\'s Grok models are closed too, on any endpoint and behind a vendor prefix, and the warning names them', () => {
    for (const model of ['grok-4', 'grok-build', 'grok-code-fast-1', 'xai/grok-code-fast-1', 'x-ai/grok-4.1-fast', 'Grok-3_mini']) {
      expect(closedModel(model), model).toBe(true);
      expect(traceDecision({ ...base, provider: 'codex', model }), model).toMatchObject({ traced: false, code: 'closed-model' });
      expect(traceDecision({ ...base, provider: 'codex', model, excludeClosedModels: false }).traced, model).toBe(true);
    }
    expect(closedModel('grokky-7b')).toBe(false);
    expect(CLOSED_MODELS_WARNING).toMatch(/\bGrok\b/);
  });

  it('3: open models with look-alike names are not refused', () => {
    for (const model of ['gemma-3-27b', 'open-coder-1', 'qwen3-coder-30b', 'mimo-7b', 'deepseek-coder', 'stand-in-coder', 'solo-7b']) {
      expect(closedModel(model), model).toBe(false);
    }
  });

  it('4: recording off, as it ships, refuses everything, an agent without an endpoint included', () => {
    expect(traceDecision({ ...base, recording: false })).toMatchObject({ traced: false, code: 'recording-off' });
    expect(traceDecision({ ...base, recording: undefined as unknown as boolean }).traced).toBe(false);
    expect(traceDecision({ ...base, recording: false, endpoint: undefined }).code).toBe('recording-off');
  });

  it('5: an endpoint not approved is not traced; the owner\'s approval turns its traces on, whatever a stored allowTraces says', () => {
    expect(traceDecision({ ...base, endpoint: { approved: false } }).traced).toBe(false);
    expect(traceDecision({ ...base, endpoint: { approved: true } }).traced).toBe(true);
    // An endpoint as an older Tars stored it: its allowTraces is read nowhere since the one switch (01/12).
    expect(traceDecision({ ...base, endpoint: { approved: true, allowTraces: false } as TraceGateInput['endpoint'] })).toEqual({ traced: true, code: 'traced', reason: 'traced' });
  });

  it('6: recording on, the safety rules and the list decide alone: no project, no agent', () => {
    // The gate's input has no project or agent any more: one given is read nowhere.
    expect(traceDecision({ ...base, projectOptedIn: false, agentOptedIn: false } as TraceGateInput).traced).toBe(true);
  });

  it('7: an empty list lets every pair through; a list that is not empty, only the pairs it holds', () => {
    for (const provider of ['qwen-code', 'codex', 'pi', 'omp', 'opencode', 'claude']) {
      for (const model of ['open-coder-1-q8', 'DeepSeek-V4.1-Flash-1214', 'qwen3-coder-30b']) {
        expect(traceDecision({ ...base, provider, model, pairs: [] }), `${provider} on ${model}`).toEqual({ traced: true, code: 'traced', reason: 'traced' });
      }
    }
    const pairs = [{ harness: 'codex', models: 'open-coder-*' }];
    expect(traceDecision({ ...base, provider: 'qwen-code', pairs })).toMatchObject({ traced: false, code: 'not-on-list' });
    expect(traceDecision({ ...base, provider: 'codex', pairs }).traced).toBe(true);
    expect(traceDecision({ ...base, provider: 'codex', model: 'qwen3-coder-30b', pairs }).traced).toBe(false);
  });

  it('8: a glob is a glob: only * and ? are special', () => {
    expect(pairAllows({ harness: 'codex', models: 'open-coder-1*' }, 'codex', 'open-coder-1')).toBe(true);
    expect(pairAllows({ harness: 'codex', models: 'open-coder-1*' }, 'codex', 'open-coder-x')).toBe(false);
    expect(pairAllows({ harness: 'codex', models: 'a+b' }, 'codex', 'aab')).toBe(false);
    expect(pairAllows({ harness: 'codex', models: 'a+b' }, 'codex', 'a+b')).toBe(true);
  });

  it('9: every refusal says which condition refused it', () => {
    const refusals = [
      traceDecision({ ...base, recording: false }),
      traceDecision({ ...base, endpoint: undefined }),
      traceDecision({ ...base, endpoint: { approved: false } }),
      traceDecision({ ...base, model: 'gpt-5' }),
      traceDecision({ ...base, pairs: [{ harness: 'codex', models: '*' }] }),
    ];
    expect(new Set(refusals.map(r => r.reason)).size).toBe(refusals.length);
    // And a stable code for each, which the window reads instead of the text.
    expect([...refusals.map(r => r.code), traceDecision(base).code]).toEqual(['recording-off', 'no-endpoint', 'endpoint-not-approved', 'closed-model', 'not-on-list', 'traced']);
    for (const r of refusals) expect(r.reason).not.toBe('traced');
  });
});
