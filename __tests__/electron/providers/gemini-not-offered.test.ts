import { describe, it, expect } from 'vitest';
import { notOfferedRefusal, offeredProviderIds } from '../../../electron/providers/not-offered';
import { getAllProviders, getProvider, isValidProvider } from '../../../electron/providers';

/**
 * No new agent on Gemini CLI (2.1.0, the owner's order of 2026-12-16). Google said on 2026-05-19 that Gemini CLI stops
 * serving free, AI Pro and AI Ultra accounts on 2026-06-18; a paid Gemini key and a company licence still work, and
 * Google points to the Antigravity CLI. An agent already on it is kept as it is.
 *
 * Every way it can fail, written before the code:
 * 1. A new agent on gemini is let through, or an agent of another provider is moved to it.
 * 2. The refusal does not say why, or does not name what to use instead: the agent that asked tries again.
 * 3. An agent already on gemini is refused a save that carries its own provider, as Edit agent's does.
 * 4. Another provider is refused with it: Antigravity, which runs Google's models, first of all; or no provider.
 * 5. The provider leaves the registry: an agent on it would silently run as Claude (getProvider's fallback).
 * 6. The ids an orchestrator is told it may ask for still hold gemini, or lose another.
 */
describe('gemini takes no new agent', () => {
  it('1, 2. a new agent, or a move to it, is refused with the reason and what to use instead', () => {
    for (const current of [undefined, null, 'claude', 'codex', 'antigravity']) {
      const why = notOfferedRefusal('gemini', current);
      expect(why, String(current)).toMatch(/Gemini CLI/);
      expect(why, String(current)).toMatch(/18 June 2026/);
      expect(why, String(current)).toMatch(/Antigravity CLI/);
      expect(why, String(current)).toMatch(/\bantigravity\b/);
    }
  });

  it('3. an agent already on it keeps it', () => {
    expect(notOfferedRefusal('gemini', 'gemini')).toBeNull();
  });

  it('4. no other provider is refused, nor no provider', () => {
    // custom-openai is retired too (custom-openai-not-offered.test.ts), for its own reason.
    for (const p of getAllProviders()) if (p.id !== 'gemini' && p.id !== 'custom-openai') expect(notOfferedRefusal(p.id), p.id).toBeNull();
    expect(notOfferedRefusal(undefined)).toBeNull();
    expect(notOfferedRefusal(null)).toBeNull();
    expect(notOfferedRefusal('local')).toBeNull();
  });

  it('5. it stays in the registry, on its own binary', () => {
    expect(isValidProvider('gemini')).toBe(true);
    expect(getProvider('gemini').binaryName).toBe('gemini');
  });

  it('6. the ids on offer are the registry\'s but gemini', () => {
    expect(offeredProviderIds()).toEqual(getAllProviders().map(p => p.id).filter(id => id !== 'gemini' && id !== 'custom-openai'));
  });
});
