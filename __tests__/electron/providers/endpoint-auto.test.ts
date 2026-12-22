import { describe, it, expect } from 'vitest';
import { endpointAutoRefusal } from '../../../electron/providers/endpoint-auto';

/**
 * Claude Code in auto mode on an inference endpoint (BAC-964).
 *
 * Measured on 18/12 on the signed 2.1.0: Claude Code 2.1.353 started with
 * `--permission-mode auto` on an endpoint answered 5 times, ran 25 tools, then
 * froze at 21:51:28Z. Its last response, ended by tool_use, never reached the
 * transcript; no request followed, its CPU was at 0 %, and Tars still showed
 * running. Its requests carried `serverClassifierRequest`: auto mode asks the
 * provider's server-side classifier whether a tool call is safe. Anthropic's
 * API answers; a third-party endpoint does not, and Claude Code waits for an
 * answer that never comes. The same task in bypass mode finished in 36 s.
 *
 * Tars cannot answer the classifier for the endpoint, so it refuses auto mode
 * for Claude Code on an endpoint, with a reason that says what to use instead.
 *
 * How it fails, written before the code:
 * 1. Claude Code in auto mode on an endpoint is accepted, at creation, update,
 *    start or over the API, and freezes the same way.
 * 2. A refusal does not say why, nor which modes work.
 * 3. The refusal also blocks bypass or normal mode, Claude Code without an
 *    endpoint, or another harness whose auto mode is its own.
 */

describe('Claude Code auto mode on an inference endpoint', () => {
  it('1, 2. is refused with a reason that names the classifier and the modes that work', () => {
    const why = endpointAutoRefusal('claude', 'auto', 'ep-0b1093');
    expect(why).toMatch(/auto mode/i);
    expect(why).toMatch(/endpoint/i);
    expect(why).toMatch(/classifier/i);
    expect(why).toMatch(/bypass|normal/);
  });

  it('1. treats no provider and local as Claude Code, which is what they run', () => {
    expect(endpointAutoRefusal(undefined, 'auto', 'ep-0b1093')).toBeTruthy();
    expect(endpointAutoRefusal('local', 'auto', 'ep-0b1093')).toBeTruthy();
  });

  it('3. leaves Claude Code on auto without an endpoint alone', () => {
    expect(endpointAutoRefusal('claude', 'auto', undefined)).toBeNull();
    expect(endpointAutoRefusal('claude', 'auto', null)).toBeNull();
    expect(endpointAutoRefusal('claude', 'auto', '')).toBeNull();
  });

  it('3. allows every other mode on an endpoint, and auto for the other harnesses', () => {
    for (const mode of ['plan', 'normal', 'bypass', undefined, null]) {
      expect(endpointAutoRefusal('claude', mode, 'ep-0b1093'), String(mode)).toBeNull();
    }
    for (const provider of ['codex', 'pi', 'qwen-code', 'opencode']) {
      expect(endpointAutoRefusal(provider, 'auto', 'ep-0b1093'), provider).toBeNull();
    }
  });
});
