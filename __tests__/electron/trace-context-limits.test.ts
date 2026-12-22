import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentStatus, AppSettings } from '../../electron/types';
import { saveEndpoint, endpointViews, type EndpointActor } from '../../electron/services/inference-endpoints';
import { endpointLaunchFor, piModelsWithEndpoint } from '../../electron/services/endpoint-harness';
import { agentCodexCatalogFile } from '../../electron/services/agent-tmp';
import { writeQwenAgentSettings } from '../../electron/services/qwen-code';
import { configureTraces } from '../../electron/services/traces-runtime';
import { getProvider } from '../../electron/providers';

/**
 * An inference endpoint's real limits, given to the harness at launch (trace feature C2): its context window and its
 * output cap, two optional fields the owner sets in the window, passed through each harness's own knob. Measured on
 * 27/11 (reports of trace-c2, fenced real binaries): codex 0.163 takes `-c model_context_window` and
 * `-c model_max_output_tokens`, and for a model it does not know assumes 258,400 tokens; Qwen Code 0.25.2 takes
 * `model.generationConfig.contextWindowSize` in its settings file, and assumes 200,000; its output cap goes by
 * QWEN_CODE_MAX_OUTPUT_TOKENS since 16/12 (L11).
 * Pi's models.json (`contextWindow`, `maxTokens`) and opencode's model `limit` (`context`, `output`) are from the docs.
 * Both measured harnesses compact on their own: `autoCompaction` is `on` for them, null where not measured.
 *
 * How it fails, written before the code (27/11):
 * L1. The limits are not kept with the endpoint, or not shown in its view.
 * L2. A window or a cap a harness cannot take is saved: under 1,024 or over 10,000,000 tokens, not a whole number, a cap
 *     of 0 or over the window. Clearing one (null) does not clear it.
 * L3. An agent sets them: only the owner does, in the window.
 * L4. A save of another field loses them.
 * L5. Codex is not given them (`-c model_context_window`, `-c model_max_output_tokens`), or is given them when the
 *     endpoint has none; what it was given is not said (`given`).
 * L6. Qwen Code's settings file does not hold them, or holds them when there are none.
 * L7. Pi's models.json does not give the launching model its limits, or gives them to another endpoint's model.
 * L8. A harness with no knob for what the endpoint gives (opencode takes a window only with a cap) is said to have been
 *     given it, or is given half.
 * L9. A value bigger than the harness allows (a settings file edited by hand: a window of 20,000,000, a cap over the
 *     window) is passed on: it is not, and `given` says null.
 * L10. (The Audit's M1 on 2.1.0, 16/12, written before its code.) Qwen Code's settings file is written twice at each
 *     launch, for the terminal's environment and then for the command: the second writing loses the limits, and Qwen
 *     Code counts on 200,000 tokens. Or an agent on no endpoint is given some.
 * L11. (QA, 16/12, on a real model, written before its code.) The cap goes in Qwen Code's `samplingParams`, with which
 *     0.25.2 sends no effort; or it is given to nobody; or an endpoint with no cap sets the variable, over the user's.
 * L12. (BAC-918, 19/12, written before its code.) A Codex agent on an endpoint gets no model catalogue in its own
 *      Codex folder, or its command line names none; or the catalogue lists anything but the endpoint model (a
 *      `codex-auto-review` entry would send Codex's automatic approval review to a model the endpoint does not serve);
 *      or a Codex agent on no endpoint is given one.
 *
 * Added on 22/12, before the code (the Audit's B1 on #997: Codex refuses a catalogue that lacks a field it requires, and
 * stops at launch; 0.146 and older want `base_instructions`, which this one does not hold):
 * L13. The catalogue goes to a launch it does nothing for: normal, bypass, or no mode.
 * L14. It goes to a Codex with no `--approve-for-me`, or to one that did not say what it has: neither asks for a review.
 * L15. It cannot be written (a full disk, something in its place) and the agent does not start. It starts without it, as
 *      before the catalogue, and the log says why.
 */

const NOW = '2026-11-27T12:00:00.000Z';
const OWNER: EndpointActor = { window: true };
const AGENT: EndpointActor = { agentId: 'agent-remote', agentName: 'Remote-Tuner' };
const base = (): AppSettings => ({ inferenceEndpoints: [] } as unknown as AppSettings);
const PROXY = 'http://127.0.0.1:31417/v1';
/** What the window's form showed when it opened: a save of an endpoint that exists names it (the stale-form guard). */
const shownOf = (e: { baseUrl: string; extraHeaders?: Record<string, string> }) => ({ baseUrl: e.baseUrl, extraHeaders: e.extraHeaders ?? {} });

function added(over: Record<string, unknown> = {}) {
  const r = saveEndpoint(base(), { name: 'Remote host', baseUrl: 'http://192.168.50.10:9000/v1', allowTraces: false, ...over }, OWNER, NOW);
  if (!r.ok) throw new Error(r.error);
  return r;
}

describe('an endpoint\'s limits', () => {
  it('L1: kept with the endpoint, and shown', () => {
    const r = added({ contextWindow: 65_536, maxOutputTokens: 16_384 });
    expect(r.endpoint).toMatchObject({ contextWindow: 65_536, maxOutputTokens: 16_384 });
    expect(endpointViews(r.settings, [])[0]).toMatchObject({ contextWindow: 65_536, maxOutputTokens: 16_384 });
    // None set: none shown, none made up.
    const none = added();
    expect(none.endpoint.contextWindow).toBeUndefined();
    expect(endpointViews(none.settings, [])[0].contextWindow).toBeUndefined();
  });

  it('L2: a window or a cap a harness cannot take is refused, and null clears', () => {
    for (const bad of [{ contextWindow: 1000 }, { contextWindow: 10_000_001 }, { contextWindow: 65_536.5 }, { contextWindow: '65536' },
      { maxOutputTokens: 0 }, { contextWindow: 8192, maxOutputTokens: 8193 }, { maxOutputTokens: -1 }]) {
      const r = saveEndpoint(base(), { name: 'x', baseUrl: 'http://192.168.50.10:9000/v1', allowTraces: false, ...bad } as never, OWNER, NOW);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/context window|output cap/);
    }
    const r = added({ contextWindow: 65_536, maxOutputTokens: 16_384 });
    const cleared = saveEndpoint(r.settings, { id: r.endpoint.id, contextWindow: null, maxOutputTokens: null, shown: shownOf(r.endpoint) } as never, OWNER, NOW);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(cleared.endpoint.contextWindow).toBeUndefined();
      expect(cleared.endpoint.maxOutputTokens).toBeUndefined();
    }
  });

  it('L3: only the owner sets them', () => {
    const r = added();
    const byAgent = saveEndpoint(r.settings, { id: r.endpoint.id, contextWindow: 65_536 } as never, AGENT, NOW);
    expect(byAgent.ok).toBe(false);
  });

  it('L4: a save of another field keeps them', () => {
    const r = added({ contextWindow: 65_536, maxOutputTokens: 16_384 });
    const renamed = saveEndpoint(r.settings, { id: r.endpoint.id, name: 'Renamed', shown: shownOf(r.endpoint) }, OWNER, NOW);
    expect(renamed.ok && renamed.endpoint).toMatchObject({ name: 'Renamed', contextWindow: 65_536, maxOutputTokens: 16_384 });
  });
});

describe('what each harness is given', () => {
  it('L5: codex gets its two knobs, and says what it was given', () => {
    const l = endpointLaunchFor('codex', { proxyBase: PROXY, model: 'open-coder', contextWindow: 65_536, maxOutputTokens: 16_384 })!;
    expect(l.args.join(' ')).toContain('-c model_context_window=65536');
    expect(l.args.join(' ')).toContain('-c model_max_output_tokens=16384');
    expect(l.given).toEqual({ contextWindow: 65_536, outputCap: 16_384, autoCompaction: 'on' });
    const none = endpointLaunchFor('codex', { proxyBase: PROXY, model: 'open-coder' })!;
    expect(none.args.join(' ')).not.toMatch(/model_context_window|model_max_output_tokens/);
    expect(none.given).toEqual({ contextWindow: null, outputCap: null, autoCompaction: 'on' });
  });

  it('L6: Qwen Code gets them in its settings file, and only when there are some', () => {
    const l = endpointLaunchFor('qwen-code', { proxyBase: PROXY, model: 'open-coder', contextWindow: 65_536, maxOutputTokens: 16_384 })!;
    expect(l.given).toEqual({ contextWindow: 65_536, outputCap: 16_384, autoCompaction: 'on' });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-limits-'));
    try {
      const system = path.join(dir, 'none.json');
      const withLimits = JSON.parse(fs.readFileSync(writeQwenAgentSettings('a1', { generation: l.given, systemFile: system }, dir), 'utf8'));
      expect(withLimits.model.generationConfig).toEqual({ contextWindowSize: 65_536 });
      const plain = JSON.parse(fs.readFileSync(writeQwenAgentSettings('a2', { effort: 'high', systemFile: system }, dir), 'utf8'));
      expect(plain.model).toEqual({ reasoningEffort: 'high' });
      const both = JSON.parse(fs.readFileSync(writeQwenAgentSettings('a3', { effort: 'high', generation: { contextWindow: 65_536, outputCap: null, autoCompaction: 'on' }, systemFile: system }, dir), 'utf8'));
      expect(both.model).toEqual({ reasoningEffort: 'high', generationConfig: { contextWindowSize: 65_536 } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('L11: Qwen Code gets its output cap in its environment, never beside its effort', () => {
    const l = endpointLaunchFor('qwen-code', { proxyBase: PROXY, model: 'open-coder', contextWindow: 65_536, maxOutputTokens: 16_384 })!;
    expect(l.env).toEqual({ OPENAI_BASE_URL: PROXY, OPENAI_MODEL: 'open-coder', QWEN_CODE_MAX_OUTPUT_TOKENS: '16384' });
    expect(endpointLaunchFor('qwen-code', { proxyBase: PROXY, model: 'open-coder', contextWindow: 65_536 })!.env).not.toHaveProperty('QWEN_CODE_MAX_OUTPUT_TOKENS');
  });

  it('L10: Qwen Code keeps them through a whole launch, whose command is built last', () => {
    const { endpoint, settings } = added({ contextWindow: 65_536, maxOutputTokens: 16_384 });
    const agent = (id: string, more: object) => ({ id, name: id, provider: 'qwen-code', model: 'open-coder', projectPath: '/p', skills: [], ...more }) as unknown as AgentStatus;
    const fleet = new Map([['limits-1', agent('limits-1', { endpointId: endpoint.id })], ['limits-2', agent('limits-2', {})]]);
    configureTraces({ getSettings: () => settings, setSettings: () => {}, writeSettings: () => {}, getAgent: (id: string) => fleet.get(id), emit: () => {} });
    const qwen = getProvider('qwen-code');
    const modelAfterLaunch = (id: string) => {
      const env = qwen.getPtyEnvVars(id, '/p', [], settings, { model: 'open-coder', effort: 'high' });
      expect(env.QWEN_CODE_MAX_OUTPUT_TOKENS, id).toBe(id === 'limits-1' ? '16384' : undefined);
      qwen.buildInteractiveCommand({ agentId: id, binaryPath: '/opt/qwen', prompt: '', model: 'open-coder', effort: 'high', permissionMode: 'auto' });
      return JSON.parse(fs.readFileSync(env.QWEN_CODE_SYSTEM_SETTINGS_PATH, 'utf8')).model;
    };
    expect(modelAfterLaunch('limits-1')).toEqual({ reasoningEffort: 'high', generationConfig: { contextWindowSize: 65_536 } });
    expect(modelAfterLaunch('limits-2')).toEqual({ reasoningEffort: 'high' });
  });

  it('L7: pi\'s models.json gives the launching model its limits, and no other', () => {
    const file = piModelsWithEndpoint({}, PROXY, ['open-coder', 'other-model'], { model: 'open-coder', contextWindow: 65_536, outputCap: 16_384 });
    const models = (file.providers as Record<string, { models: Array<Record<string, unknown>> }>)['tars-endpoint'].models;
    expect(models.find(m => m.id === 'open-coder')).toEqual({ id: 'open-coder', contextWindow: 65_536, maxTokens: 16_384 });
    expect(models.find(m => m.id === 'other-model')).toEqual({ id: 'other-model' });
    const l = endpointLaunchFor('pi', { proxyBase: PROXY, model: 'open-coder', contextWindow: 65_536, maxOutputTokens: 16_384 })!;
    expect(l.given).toEqual({ contextWindow: 65_536, outputCap: 16_384, autoCompaction: null });
  });

  it('L8: a harness with no knob for what the endpoint gives says null, and is given nothing', () => {
    const both = endpointLaunchFor('opencode', { proxyBase: PROXY, model: 'open-coder', contextWindow: 65_536, maxOutputTokens: 16_384 })!;
    const config = JSON.parse(both.env.OPENCODE_CONFIG_CONTENT);
    expect(config.provider['tars-endpoint'].models['open-coder'].limit).toEqual({ context: 65_536, output: 16_384 });
    expect(both.given).toEqual({ contextWindow: 65_536, outputCap: 16_384, autoCompaction: null });
    const half = endpointLaunchFor('opencode', { proxyBase: PROXY, model: 'open-coder', contextWindow: 65_536 })!;
    expect(JSON.parse(half.env.OPENCODE_CONFIG_CONTENT).provider['tars-endpoint'].models['open-coder'].limit).toBeUndefined();
    expect(half.given).toEqual({ contextWindow: null, outputCap: null, autoCompaction: null });
  });

  it('L9: a value bigger than the harness allows is not passed on', () => {
    const big = endpointLaunchFor('codex', { proxyBase: PROXY, model: 'open-coder', contextWindow: 20_000_000, maxOutputTokens: 16_384 })!;
    expect(big.args.join(' ')).not.toContain('model_context_window');
    expect(big.args.join(' ')).toContain('model_max_output_tokens=16384');
    expect(big.given).toMatchObject({ contextWindow: null, outputCap: 16_384 });
    const over = endpointLaunchFor('qwen-code', { proxyBase: PROXY, model: 'open-coder', contextWindow: 8192, maxOutputTokens: 9000 })!;
    expect(over.given).toMatchObject({ contextWindow: 8192, outputCap: null });
  });

  /** A codex whose --help lists `flags`, its answer read as a launch reads it. */
  const codexWith = async (flags: string[]) => {
    const bin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-codex-catalogue-')), 'codex');
    fs.writeFileSync(bin, `#!/bin/sh\ncat <<'EOF'\nCodex CLI\n${flags.map(f => `      ${f}`).join('\n')}\nEOF\n`, { mode: 0o755 });
    await getProvider('codex').prepareLaunch!(bin, 'auto');
    return bin;
  };
  const WITH_REVIEW = ['--approve-for-me', '--dangerously-bypass-approvals-and-sandbox', '--ask-for-approval'];
  const WITHOUT_REVIEW = WITH_REVIEW.slice(1);
  const MODES = ['normal', 'auto', 'bypass', undefined] as const;
  /** Two Codex agents, `<name>-on` on an endpoint and `<name>-off` on none, and the line each starts on. */
  const codexAgents = (name: string) => {
    const { endpoint, settings } = added({ contextWindow: 65_536, maxOutputTokens: 16_384 });
    const agent = (id: string, more: object) => ({ id, name: id, provider: 'codex', model: 'open-coder', projectPath: '/p', skills: [], ...more }) as unknown as AgentStatus;
    const fleet = new Map([[`${name}-on`, agent(`${name}-on`, { endpointId: endpoint.id })], [`${name}-off`, agent(`${name}-off`, {})]]);
    configureTraces({ getSettings: () => settings, setSettings: () => {}, writeSettings: () => {}, getAgent: (id: string) => fleet.get(id), emit: () => {} });
    return (who: 'on' | 'off', binaryPath: string, permissionMode: typeof MODES[number]) =>
      getProvider('codex').buildInteractiveCommand({ agentId: `${name}-${who}`, binaryPath, prompt: '', model: 'open-coder', effort: 'high', permissionMode });
  };

  it.skipIf(process.platform === 'win32')('L12: Codex on an endpoint gets a catalogue of its model alone, in its own folder, named on its command line', async () => {
    const bin = await codexWith(WITH_REVIEW);
    const lineOf = codexAgents('cat12');
    const file = agentCodexCatalogFile('cat12-on');
    expect(lineOf('on', bin, 'auto')).toContain(`model_catalog_json=${JSON.stringify(file)}`);
    const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(catalog.models).toHaveLength(1);
    expect(catalog.models[0].slug).toBe('open-coder');
    expect(JSON.stringify(catalog)).not.toContain('codex-auto-review');
    expect(catalog.models[0]).toMatchObject({ context_window: 65_536, max_context_window: 65_536 });
    expect(lineOf('off', bin, 'auto')).not.toContain('model_catalog_json');
    expect(fs.existsSync(agentCodexCatalogFile('cat12-off'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('L13: only in auto, the one mode that asks for a review', async () => {
    const bin = await codexWith(WITH_REVIEW);
    const lineOf = codexAgents('cat13');
    expect(MODES.map(mode => [mode, lineOf('on', bin, mode).includes('model_catalog_json')])).toEqual([['normal', false], ['auto', true], ['bypass', false], [undefined, false]]);
  });

  it.skipIf(process.platform === 'win32')('L14: never to a Codex without the automatic review, nor to one that did not answer', async () => {
    const older = await codexWith(WITHOUT_REVIEW);
    const lineOf = codexAgents('cat14');
    for (const bin of [older, '/opt/no-such-codex']) for (const mode of MODES) expect(lineOf('on', bin, mode), `${bin}, ${mode}`).not.toContain('model_catalog_json');
    expect(fs.existsSync(agentCodexCatalogFile('cat14-on'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('L15: a catalogue that cannot be written does not stop the launch', async () => {
    const bin = await codexWith(WITH_REVIEW);
    const lineOf = codexAgents('cat15');
    fs.mkdirSync(agentCodexCatalogFile('cat15-on'));
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const line = lineOf('on', bin, 'auto');
      expect(line).toContain('--approve-for-me');
      expect(line).not.toContain('model_catalog_json');
      expect(warned.mock.calls.flat().join(' ')).toContain('model catalogue');
    } finally {
      warned.mockRestore();
    }
  });
});
