/**
 * Why a turn that ended in error did, when its model could not answer (BAC-1245). Null for the task's own error, and
 * for one that names neither: a queue never waits on a guess. 'account' is a key, an account or a sign-in refused, which
 * only a person ends; 'refused' passes by itself.
 */
export type ModelFailure = 'network' | 'refused' | 'account' | 'limit';

/** The names Claude Code, Qwen Code, Grok and Kilo give an error: a refusal, or the task's own whatever its words. */
const REFUSALS = new Set(['server_error', 'rate_limit']);
const ACCOUNTS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'cloud_credential_error', 'ProviderAuthError']);
const TASKS_OWN = new Set(['invalid_request', 'max_output_tokens', 'model_not_found', 'MessageOutputLengthError', 'ContextOverflowError']);

const LIMIT = /hit your [\w ]*limit|usage limit|spend(?:ing)? limit|quota exceeded|insufficient[_ ]quota|credit balance/i;
const NETWORK = /\bE(?:CONNREFUSED|CONNRESET|NOTFOUND|TIMEDOUT|AI_AGAIN|NETUNREACH|HOSTUNREACH)\b|unable to connect|can't reach the api|no internet route|couldn't connect through|connection (?:error|failed|refused|dropped|lost)|request timed out|no response from api|fetch failed|stream disconnected|error sending request|endpoint_unreachable|endpoint could not be reached/i;
const ACCOUNT = /(?:^|api error:? |http |status(?: code)?:? )40[13]\b/i;
const REFUSED = /(?:^|api error:? |http |status(?: code)?:? )(?:429|5\d\d)\b|overloaded|at capacity|rate limit|too many requests|service unavailable/i;

export function modelFailureOf(kind: string | undefined, message: string | undefined): ModelFailure | null {
  const words = message ?? '';
  if (TASKS_OWN.has(kind ?? '')) return null;
  if (kind === 'billing_error' || LIMIT.test(words)) return 'limit';
  if (NETWORK.test(words)) return 'network';
  if (ACCOUNTS.has(kind ?? '') || ACCOUNT.test(words)) return 'account';
  return REFUSALS.has(kind ?? '') || REFUSED.test(words) ? 'refused' : null;
}
