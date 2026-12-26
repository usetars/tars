/**
 * Whether a turn ended because its model could not answer (electron/core/model-failure.ts, BAC-1245): the network, a
 * server that refuses, an account at its limit. Read from the name and the words the CLI ends its turn with.
 *
 * How it fails, written before the code:
 * M1 a cut network is taken for the task's own error: the queue goes on, and each task fails in turn;
 * M2 a server that refuses for a while (overloaded, 5xx, a passing 429) is not recognised;
 * M7 a key, an account or a sign-in it no longer takes is read as a refusal that passes: only a person ends it;
 * M3 an account at its limit is not recognised, or is taken for a passing refusal, whose return is not known;
 * M4 an error of the task itself (a request the model refuses, an answer too long, a full context, a model that does
 *    not exist) is taken for an unreachable model, whatever its words: the queue stops for nothing;
 * M5 a CLI that gives only words (codex, pi) is not read, or a number in a sentence is taken for an HTTP status;
 * M6 an error with no name and no words, or a name every object has ("constructor"), pauses or throws.
 */
import { describe, it, expect } from 'vitest';
import { modelFailureOf } from '../../../electron/core/model-failure';

const each = (cases: [string | undefined, string | undefined][], expected: string | null) => {
  for (const [kind, message] of cases) expect(modelFailureOf(kind, message), `${kind}: ${message}`).toBe(expected);
};

describe('a turn that ended in error', () => {
  it('M1: a network that is cut is the network, under whatever name the CLI gives it', () => {
    each([
      ['server_error', 'API Error: Unable to connect to API (ECONNREFUSED)'],
      ['unknown', "Can't reach the API server (ENOTFOUND)"],
      ['unknown', 'No internet route (ENETUNREACH)'],
      ['server_error', 'API Error: Connection lost mid-response. The response above may be incomplete.'],
      ['server_error', 'Request timed out'],
      ['unknown', 'API Error: No response from API (waited 3m, then 10m on the retry).'],
      ['server_error', 'API Error: 502 {"error":{"type":"endpoint_unreachable","message":"The endpoint could not be reached (ECONNREFUSED)."}}'],
      ['UnknownError', 'fetch failed'],
      ['pi_turn_failed', 'Connection error.'],
      ['codex_turn_failed', 'stream disconnected before completion: error sending request for url'],
      // Codex on a model server, through Tars's own relay, which answers 502 (BAC-1254): the code, or what stands for it.
      ['codex_turn_failed', 'unexpected status 502 Bad Gateway: The endpoint could not be reached (ETIMEDOUT).'],
      ['codex_turn_failed', 'unexpected status 502 Bad Gateway: The endpoint could not be reached (no answer).'],
    ], 'network');
  });

  it('M2: a server that refuses', () => {
    each([
      ['server_error', 'API Error: Repeated 529 Overloaded errors. The API is at capacity.'],
      ['server_error', 'API Error: 500 Internal server error.'],
      ['rate_limit', 'API Error: Rate limit reached'],
    ], 'refused');
  });

  it('M7: a key, an account or a sign-in refused', () => {
    each([
      ['authentication_failed', 'Not logged in · Please run /login'],
      ['account_on_hold', ''],
      ['ProviderAuthError', 'invalid key'],
      ['unknown', 'API Error: 403 the endpoint is not approved'],
      ['pi_turn_failed', '401 Unauthorized'],
    ], 'account');
  });

  it('M3: an account at its limit', () => {
    each([
      ['rate_limit', "You've hit your session limit · resets 3:45pm"],
      ['rate_limit', "You've hit your weekly limit · resets Mon 12:00am"],
      ['rate_limit', "You've hit your monthly spend limit"],
      ['billing_error', 'Credit balance is too low'],
      ['APIError', 'quota exceeded'],
      ['codex_turn_failed', "You've hit your usage limit."],
    ], 'limit');
  });

  it("M4: the task's own error is none of them, whatever its words", () => {
    each([
      ['invalid_request', 'API Error: 400 the tool answered: connect ECONNREFUSED 127.0.0.1:5432'],
      ['max_output_tokens', 'API Error: the answer went past the 500 output token maximum'],
      ['model_not_found', 'There is an issue with the selected model'],
      ['MessageOutputLengthError', 'fetch failed'],
      ['codex_turn_failed', "The 'gpt-5-codex-mini' model is not supported when using Codex with a ChatGPT account."],
      ['codex_turn_failed', 'unexpected status 400 Bad Request'],
      ['unknown', 'Something the CLI did not name'],
    ], null);
  });

  it('M5: words alone, where a status is a status and not any number', () => {
    each([['pi_turn_failed', '503 overloaded'], ['pi_turn_failed', '429 Too Many Requests'], [undefined, 'HTTP 502'],
      ['codex_turn_failed', 'exceeded retry limit, last status: 429 Too Many Requests'], ['codex_turn_failed', 'unexpected status 503 Service Unavailable']], 'refused');
    each([['pi_turn_failed', 'the file has 503 lines'], ['pi_turn_failed', 'expected 429 tokens']], null);
  });

  it('M6: nothing said, or a name every object has, is no outage', () => {
    each([[undefined, undefined], ['', ''], ['constructor', ''], ['__proto__', 'x']], null);
  });
});
