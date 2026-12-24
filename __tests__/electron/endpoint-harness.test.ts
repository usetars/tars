import { describe, it, expect } from 'vitest';
import { endpointLaunchFor, piModelsWithEndpoint, codexModelCatalog, ENDPOINT_TOKEN_VAR, ENDPOINT_PROVIDER_ID } from '../../electron/services/endpoint-harness';

/**
 * What each harness is given to run on an inference endpoint through Tars's proxy (native traces), one
 * function per harness so a new one plugs in. Measured on 19/11 against the stand-in endpoint: Codex 0.163 through
 * `-c model_providers.*` with wire_api "responses" (it refuses "chat"), Qwen Code 0.25.2 through OPENAI_* and
 * `--auth-type openai`, Pi 1.5.2 through a models.json provider, opencode 1.19.6 through OPENCODE_CONFIG_CONTENT.
 *
 * How it fails, written before the code (19/11):
 * 1. A real key appears anywhere in what a harness is given: an argument, a variable, a file. Only the name of the
 *    variable that holds the terminal's proxy token, or the variable itself, filled in at spawn.
 * 2. Codex is given wire_api "chat", which 0.163 refuses at load; or a provider with no env_key, so it sends nothing.
 * 3. The user's own config is touched for codex, qwen or opencode (all three take the endpoint from the command
 *    line or the environment); for pi, the user's other providers in models.json are changed or dropped.
 * 4. A model id with TOML, JSON or shell metacharacters reaches a config value unescaped.
 * 5. opencode is given the bare model id, which it reads as a provider of its own.
 * 6. Qwen Code keeps the key a user set for its own provider: OPENAI_API_KEY must be the proxy token, filled at spawn.
 * 7. A harness that is not one of the five gets a launch.
 *
 * Added before the code, 17/12 (BAC-906 line 14: Claude Code on an endpoint is traced as the others are, through the same
 * proxy, which already relays Anthropic Messages):
 * 8. Claude Code is pointed anywhere but the proxy, or at the proxy with /v1, which it doubles (it appends
 *    /v1/messages itself).
 * 9. The terminal's token reaches claude as ANTHROPIC_API_KEY, which an interactive Claude Code asks about before it
 *    uses it (nothing answers in an agent's terminal), or not at all; or an ANTHROPIC_API_KEY the user's shell exports
 *    is left to go out as x-api-key. The token goes in ANTHROPIC_AUTH_TOKEN only, filled at spawn, and the key
 *    variable is blanked.
 * 10. A side call of Claude Code (a title, a subagent, its small fast model) names a claude-* model: a 404 at an open
 *     endpoint, and a closed model in the trace. Every model variable it reads names the endpoint's model.
 * 11. Its nonessential traffic is left on: the count_tokens preflight, which Ollama answers 404 (and then degrades).
 * 12. The endpoint's output cap is not passed (CLAUDE_CODE_MAX_OUTPUT_TOKENS), or a context window is said given when
 *     no knob of claude's for it is measured.
 * 13. A model id with metacharacters reaches claude's environment; or gemini, custom-openai, grok, omp or
 *     antigravity gets a launch before its own case is written and measured.
 *
 * Added before the code, 19/12 (BAC-918: a Codex agent on an endpoint in auto mode gets --approve-for-me, and Codex's
 * automatic approval review asks the endpoint for codex-auto-review, which it does not serve: 404 No such model, and
 * the escalation is refused, a memory_write among them):
 * 14. The launch here names a catalogue: which Codex takes one, and in which mode, is known where its line is built
 *     (codex-provider.ts; trace-context-limits.test.ts, L12 to L15).
 * 15. The catalogue Tars writes lists anything but the endpoint model, includes `codex-auto-review`, or lacks a field
 *     Codex 0.178 requires of a ModelInfo, or the instructions template without which it refuses the catalogue.
 * 16. The catalogue entry keeps Codex's 272,000-token fallback when the endpoint's owner set another window, or drops
 *     the window when none was set.
 * 17. A model slug with metacharacters reaches the catalogue: it is refused as the launch is.
 *
 * Added before the code, 22/12 (the Audit's B1 on #997):
 * 18. The entry lacks `supports_parallel_tool_calls`, which Codex 0.147 requires: it refuses the catalogue, "failed to
 *     parse model_catalog_json", and stops at launch.
 */

const BASE = 'http://127.0.0.1:31417/v1';
const KEYISH = /sk-|real-key/;

describe('endpoint launches', () => {
  it('1 and 2: codex gets a provider on the proxy, Responses, the token by variable name only', () => {
    const l = endpointLaunchFor('codex', { proxyBase: BASE, model: 'open-coder-1' })!;
    const joined = l.args.join(' ');
    expect(joined).toContain(`model_providers.${ENDPOINT_PROVIDER_ID}.base_url="${BASE}"`);
    expect(joined).toContain(`model_providers.${ENDPOINT_PROVIDER_ID}.wire_api="responses"`);
    expect(joined).toContain(`model_providers.${ENDPOINT_PROVIDER_ID}.env_key="${ENDPOINT_TOKEN_VAR}"`);
    expect(joined).toContain(`model_provider="${ENDPOINT_PROVIDER_ID}"`);
    expect(joined).not.toContain('"chat"');
    expect(l.tokenVars).toEqual([ENDPOINT_TOKEN_VAR]);
    expect(JSON.stringify(l)).not.toMatch(KEYISH);
  });

  it('3 and 6: qwen-code takes the endpoint from its environment, the token in OPENAI_API_KEY', () => {
    const l = endpointLaunchFor('qwen-code', { proxyBase: BASE, model: 'GLM' })!;
    expect(l.env).toEqual({ OPENAI_BASE_URL: BASE, OPENAI_MODEL: 'GLM' });
    expect(l.tokenVars).toEqual(['OPENAI_API_KEY']);
    expect(l.args).toEqual(['--auth-type', 'openai']);
    expect(l.files ?? []).toEqual([]);
  });

  it('3 and 5: opencode gets an inline provider and its model as provider/model', () => {
    const l = endpointLaunchFor('opencode', { proxyBase: BASE, model: 'GLM' })!;
    const config = JSON.parse(l.env.OPENCODE_CONFIG_CONTENT);
    const provider = config.provider[ENDPOINT_PROVIDER_ID];
    expect(provider.npm).toBe('@ai-sdk/openai-compatible');
    expect(provider.options).toEqual({ baseURL: BASE, apiKey: `{env:${ENDPOINT_TOKEN_VAR}}` });
    expect(provider.models.GLM).toMatchObject({ tool_call: true });
    expect(l.modelArg).toBe(`${ENDPOINT_PROVIDER_ID}/GLM`);
    expect(l.tokenVars).toEqual([ENDPOINT_TOKEN_VAR]);
  });

  it('3 and 5: kilo (a fork of opencode) gets the same inline provider, in KILO_CONFIG_CONTENT', () => {
    // kilo 7.9.0 reads no OPENCODE_* variable (none is in its bundle) and resolves {env:} in KILO_CONFIG_CONTENT
    // (measured without a model on 17/12, `kilo debug config`).
    const l = endpointLaunchFor('kilo', { proxyBase: BASE, model: 'GLM', contextWindow: 131072, maxOutputTokens: 8192 })!;
    expect(l.env.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    const config = JSON.parse(l.env.KILO_CONFIG_CONTENT);
    const provider = config.provider[ENDPOINT_PROVIDER_ID];
    expect(provider.npm).toBe('@ai-sdk/openai-compatible');
    expect(provider.options).toEqual({ baseURL: BASE, apiKey: `{env:${ENDPOINT_TOKEN_VAR}}` });
    expect(provider.models.GLM).toMatchObject({ tool_call: true, limit: { context: 131072, output: 8192 } });
    expect(l.modelArg).toBe(`${ENDPOINT_PROVIDER_ID}/GLM`);
    expect(l.tokenVars).toEqual([ENDPOINT_TOKEN_VAR]);
    expect(l.args).toEqual([]);
    expect(JSON.stringify(l)).not.toMatch(KEYISH);
  });

  it('3: pi gets a provider of Tars in its models.json, and the user\'s own providers stay as they were', () => {
    const l = endpointLaunchFor('pi', { proxyBase: BASE, model: 'GLM' })!;
    expect(l.args).toEqual(['--provider', ENDPOINT_PROVIDER_ID]);
    const mine = { providers: { ollama: { baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', apiKey: 'ollama', models: [{ id: 'q' }] } }, other: 1 };
    const next = piModelsWithEndpoint(mine, BASE, ['GLM', 'Qwen']) as typeof mine & { providers: Record<string, unknown> };
    expect(next.providers.ollama).toEqual(mine.providers.ollama);
    expect(next.other).toBe(1);
    expect(next.providers[ENDPOINT_PROVIDER_ID]).toEqual({
      baseUrl: BASE, api: 'openai-completions', apiKey: `$${ENDPOINT_TOKEN_VAR}`, models: [{ id: 'GLM' }, { id: 'Qwen' }],
    });
    expect(piModelsWithEndpoint(undefined, BASE, ['GLM'])).toMatchObject({ providers: { [ENDPOINT_PROVIDER_ID]: { models: [{ id: 'GLM' }] } } });
  });

  it('4: a model id with metacharacters is refused rather than escaped into a config', () => {
    for (const model of ['a"b', "a'b", 'a b', 'a\nb', 'a$b', 'a`b', 'a\\b', '']) {
      for (const h of ['codex', 'qwen-code', 'pi', 'opencode', 'claude', 'kilo'] as const) {
        expect(endpointLaunchFor(h, { proxyBase: BASE, model }), `${h} ${JSON.stringify(model)}`).toBeNull();
      }
    }
    expect(endpointLaunchFor('codex', { proxyBase: BASE, model: 'org/Model-1.5:fp8_x' })).not.toBeNull();
  });

  it('7 and 13: only the harnesses whose case is written', () => {
    for (const h of ['gemini', 'custom-openai', 'grok', 'omp', 'antigravity', 'deepseek', 'ollama']) {
      expect(endpointLaunchFor(h, { proxyBase: BASE, model: 'GLM' }), h).toBeNull();
    }
  });

  it('8 and 9: claude goes to the proxy without /v1, the token in ANTHROPIC_AUTH_TOKEN only, the key variable blank', () => {
    const l = endpointLaunchFor('claude', { proxyBase: BASE, model: 'qwen3-coder:30b' })!;
    expect(l.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:31417');
    expect(l.env.ANTHROPIC_API_KEY).toBe('');
    expect(l.tokenVars).toEqual(['ANTHROPIC_AUTH_TOKEN']);
    expect('ANTHROPIC_AUTH_TOKEN' in l.env).toBe(false);
    expect(l.args).toEqual([]);
    expect(l.files ?? []).toEqual([]);
    expect(JSON.stringify(l)).not.toMatch(KEYISH);
    expect(endpointLaunchFor('claude', { proxyBase: `${BASE}/`, model: 'GLM' })!.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:31417');
  });

  it('10 and 11: every model claude reads is the endpoint\'s, and its nonessential traffic is off', () => {
    const l = endpointLaunchFor('claude', { proxyBase: BASE, model: 'org/open-coder-1.5:q8' })!;
    for (const name of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
      expect(l.env[name], name).toBe('org/open-coder-1.5:q8');
    }
    expect(Object.entries(l.env).filter(([, v]) => /claude|sonnet|opus|haiku/i.test(v))).toEqual([]);
    expect(l.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
  });

  it('12: claude is given the output cap, and no context window is said given', () => {
    const l = endpointLaunchFor('claude', { proxyBase: BASE, model: 'GLM', contextWindow: 131072, maxOutputTokens: 8192 })!;
    expect(l.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('8192');
    expect(l.given).toEqual({ contextWindow: null, outputCap: 8192, autoCompaction: null });
    const none = endpointLaunchFor('claude', { proxyBase: BASE, model: 'GLM' })!;
    expect('CLAUDE_CODE_MAX_OUTPUT_TOKENS' in none.env).toBe(false);
    expect(none.given).toEqual({ contextWindow: null, outputCap: null, autoCompaction: null });
  });

  it('14: the launch names no catalogue, and says which model it is for', () => {
    const l = endpointLaunchFor('codex', { proxyBase: BASE, model: 'open-coder-1' })!;
    expect(l.args.join(' ')).not.toContain('model_catalog_json');
    expect(l.model).toBe('open-coder-1');
  });

  it('15: the codex model catalogue lists the endpoint model alone, with the fields Codex 0.178 requires', () => {
    const catalog = codexModelCatalog('open-coder-1');
    expect(catalog.models).toHaveLength(1);
    const model = catalog.models[0];
    expect(model.slug).toBe('open-coder-1');
    expect(JSON.stringify(catalog)).not.toContain('codex-auto-review');
    for (const key of ['slug', 'display_name', 'description', 'supported_reasoning_levels', 'shell_type', 'visibility',
      'supported_in_api', 'priority', 'availability_nux', 'upgrade', 'support_verbosity', 'default_verbosity',
      'apply_patch_tool_type', 'truncation_policy', 'experimental_supported_tools']) {
      expect(model, key).toHaveProperty(key);
    }
    expect(model.model_messages.instructions_template).toContain('You are a coding agent running in the Codex CLI');
    expect(model).toMatchObject({
      slug: 'open-coder-1', display_name: 'open-coder-1', description: null,
      supported_reasoning_levels: [], shell_type: 'unified_exec', visibility: 'none', supported_in_api: true,
      priority: 99, availability_nux: null, upgrade: null, support_verbosity: false, default_verbosity: null,
      apply_patch_tool_type: null, truncation_policy: { mode: 'bytes', limit: 10_000 }, experimental_supported_tools: [],
      include_apps_usage_instructions: false, supports_reasoning_summary_parameter: true, default_reasoning_summary: 'auto',
      web_search_tool_type: 'text', effective_context_window_percent: 95, input_modalities: ['text', 'image'],
    });
  });

  it('16: the catalogue carries the endpoint window, else Codex 0.178 fallback of 272,000 tokens', () => {
    expect(codexModelCatalog('open-coder-1').models[0]).toMatchObject({ context_window: 272_000, max_context_window: 272_000 });
    expect(codexModelCatalog('open-coder-1', 65_536).models[0]).toMatchObject({ context_window: 65_536, max_context_window: 65_536 });
  });

  it('18: the entry has the field Codex 0.147 requires, with the value 0.147 gives a model it does not know', () => {
    expect(codexModelCatalog('open-coder-1').models[0]).toMatchObject({ supports_parallel_tool_calls: false });
  });

  it('17: a model id with metacharacters is refused by the catalogue as it is by the launch', () => {
    expect(() => codexModelCatalog('a"b')).toThrow();
  });
});
