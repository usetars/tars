import { describe, it, expect } from 'vitest';
import { closedModel, requestDecision, type TraceGateInput } from '../../electron/services/trace-gate';

/**
 * Each request of a traced session, checked by the session's own rules (BAC-877, O1 of the privacy test of 16/12).
 * Tars checked the agent's model when a session opened and when it was sent, never the model each request named or
 * the endpoint served: a CLI asking for a closed model mid-session had its answers recorded and sent.
 *
 * How it fails, written before the code (17/12):
 * 1. A request asking for a closed model, on a session opened on an open one, is let through.
 * 2. A request served by a closed model (an endpoint that routes, `openrouter/auto`), asking for an open one, is let
 *    through.
 * 3. A request asking for a model off the owner's list of pairs is let through. (Since the two switches of 18/12 an
 *    empty list lets every pair through; and recording turned off since the session opened refuses every request.)
 * 4. A request with no served model (an error, a stream cut) is refused for that alone.
 * 5. With the owner's switch for closed models off, a closed model on the list is still refused (the rule must be the
 *    session's, not a stricter one).
 * 6. The rule by name misses closed models: Bedrock names (`us.anthropic.claude-...`), `chatgpt-4o-latest`,
 *    `azure-gpt-5`, `grok-4`, `openrouter/auto`; or it now refuses open ones: deepseek, qwen, glm, gemma, kimi,
 *    llama, mistral.
 *    (The Audit's M3 on #932, 17/12, before its fix.) Or a vendor prefix joined with a dot (`xai.grok-…`,
 *    `google.gemini-…`), or OpenAI's `codex-mini-latest`, passes; or `grokky` and `codestral` are closed.
 */

const session: TraceGateInput = {
  provider: 'codex', model: 'open-coder-1',
  endpoint: { approved: true },
  recording: true, excludeClosedModels: true, pairs: [{ harness: 'codex', models: 'open-*' }],
};

describe('each request of a traced session', () => {
  it('an open model on the list, asked and served, is traced', () => {
    expect(requestDecision(session, { asked: 'open-coder-1', served: 'open-coder-1' }).traced).toBe(true);
  });

  it('1. a closed model asked for is refused', () => {
    expect(requestDecision({ ...session, pairs: [] }, { asked: 'anthropic/claude-sonnet-5-5', served: 'open-coder-1' }))
      .toMatchObject({ traced: false, code: 'closed-model' });
  });

  it('2. a closed model served is refused', () => {
    expect(requestDecision({ ...session, pairs: [] }, { asked: 'open-coder-1', served: 'gpt-5' }))
      .toMatchObject({ traced: false, code: 'closed-model' });
  });

  it('3. a model off the list, asked or served, is refused; with an empty list, none is', () => {
    expect(requestDecision(session, { asked: 'other-model-not-on-the-list', served: 'open-coder-1' })).toMatchObject({ traced: false, code: 'not-on-list' });
    expect(requestDecision(session, { asked: 'open-coder-1', served: 'other-model-not-on-the-list' })).toMatchObject({ traced: false, code: 'not-on-list' });
    expect(requestDecision({ ...session, pairs: [] }, { asked: 'other-model-not-on-the-list', served: 'other-model-not-on-the-list' }).traced).toBe(true);
  });

  it('3b. recording turned off: every request is refused, whatever its models', () => {
    expect(requestDecision({ ...session, recording: false }, { asked: 'open-coder-1', served: 'open-coder-1' })).toMatchObject({ traced: false, code: 'recording-off' });
    expect(requestDecision({ ...session, recording: false }, {})).toMatchObject({ traced: false, code: 'recording-off' });
  });

  it('4. no served model is not a refusal by itself', () => {
    expect(requestDecision(session, { asked: 'open-coder-1' }).traced).toBe(true);
    expect(requestDecision(session, {}).traced).toBe(true);
  });

  it('5. the session\'s own rule: the switch for closed models off lets a closed model through', () => {
    const open = { ...session, excludeClosedModels: false, pairs: [] };
    expect(requestDecision(open, { asked: 'gpt-5', served: 'gpt-5' }).traced).toBe(true);
  });

  it('6. the closed models the rule by name missed, and the open ones it must leave', () => {
    for (const m of ['us.anthropic.claude-3-5-sonnet-20240620-v1:0', 'anthropic.claude-v2', 'chatgpt-4o-latest', 'azure-gpt-5', 'grok-4', 'xai/grok-3-mini', 'openrouter/auto',
      'bedrock/us.anthropic.claude-3-7-sonnet-20250219-v1:0', 'xai.grok-4', 'google.gemini-2.5-pro', 'codex-mini-latest']) {
      expect(closedModel(m), m).toBe(true);
    }
    for (const m of ['deepseek-v4-flash', 'DeepSeek-V4.1-Flash-1214', 'qwen3-coder-480b', 'glm-4.6', 'gemma-3-27b', 'kimi-k2', 'llama-3.3-70b', 'mistral-large', 'open-coder-1',
      'grokky-7b', 'codestral-22b', 'mistral/codestral-latest']) {
      expect(closedModel(m), m).toBe(false);
    }
  });
});
