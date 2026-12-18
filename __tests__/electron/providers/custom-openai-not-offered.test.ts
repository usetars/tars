import { describe, it, expect } from 'vitest';
import { notOfferedRefusal, offeredProviderIds } from '../../../electron/providers/not-offered';
import { getAllProviders, getProvider, isValidProvider } from '../../../electron/providers';

/**
 * No new agent on the old Custom (OpenAI-compatible) provider (2.1.0, the owner's order of 2026-12-18: one place for a
 * model server of one's own, Settings > AI providers > Custom (OpenAI-compatible), whose list is the model servers).
 * The old provider ran Claude Code through Tars's translator on one address (customOpenAI* settings); an agent
 * already on it keeps it, with its address and key, and starts as before. No data is moved.
 *
 * Every way it can fail, written before the code (2026-12-18):
 * 1. A new agent on custom-openai is let through, or an agent of another provider is moved to it.
 * 2. The refusal does not say where to go instead (the model servers, in Settings > AI providers), or is prose.
 * 3. An agent already on custom-openai is refused a save that carries its own provider, as Edit agent's does.
 * 4. Another provider is refused with it: venice, which shares its translator, first of all; or no provider.
 * 5. The provider leaves the registry: an agent on it would silently run as plain Claude (getProvider's fallback),
 *    away from its address.
 * 6. The ids an orchestrator is told it may ask for still hold custom-openai, or lose another.
 */
describe('custom-openai takes no new agent', () => {
  it('1, 2. a new agent, or a move to it, is refused, the model servers named, in one short sentence', () => {
    for (const current of [undefined, null, 'claude', 'codex', 'venice']) {
      const why = notOfferedRefusal('custom-openai', current);
      expect(why, String(current)).toMatch(/Custom \(OpenAI-compatible\)/);
      expect(why, String(current)).toMatch(/model servers/);
      expect(why, String(current)).toMatch(/Settings > AI providers/);
      expect(why!.length, String(current)).toBeLessThanOrEqual(100);
      expect(why, String(current)).not.toMatch(/[\u2013\u2014]/);
      // Every caller ends it with its own period ("Not created: <reason>."): none of its own (seen "providers.." on the VM).
      expect(why, String(current)).not.toMatch(/\.$/);
    }
  });

  it('3. an agent already on it keeps it', () => {
    expect(notOfferedRefusal('custom-openai', 'custom-openai')).toBeNull();
  });

  it('4. no provider is refused but the two retired ones, nor no provider', () => {
    for (const p of getAllProviders()) {
      if (p.id !== 'custom-openai' && p.id !== 'gemini') expect(notOfferedRefusal(p.id), p.id).toBeNull();
    }
    expect(notOfferedRefusal('venice')).toBeNull();
    expect(notOfferedRefusal(undefined)).toBeNull();
    expect(notOfferedRefusal(null)).toBeNull();
    expect(notOfferedRefusal('local')).toBeNull();
  });

  it('5. it stays in the registry, on the claude binary', () => {
    expect(isValidProvider('custom-openai')).toBe(true);
    expect(getProvider('custom-openai').id).toBe('custom-openai');
    expect(getProvider('custom-openai').binaryName).toBe('claude');
  });

  it('6. the ids on offer are the registry\'s but the retired ones', () => {
    expect(offeredProviderIds()).toEqual(getAllProviders().map(p => p.id).filter(id => id !== 'gemini' && id !== 'custom-openai'));
  });
});
