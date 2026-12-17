import { describe, it, expect } from 'vitest';
import { spendText, unpricedThisMonth, usageHourRows, usageRows, usageWindow, windowTotals } from '../../src/lib/usage-window';

/**
 * The Usage page's tiles, bars, provider rows and budget rows when a price is not known (2.1.0, BAC-906 line 9: a
 * price not known written unknown, never 0). The main process says which (#929): a ledger row's `costKnown: false`
 * (some of its turns have no known price, its `costUSD` only the priced part), and the transcripts' `unpricedModels`
 * (models whose replies have no price, counted at nothing). Frame: `Usage · a price not known`, and its light copy.
 *
 * Written before the code. How it can fail:
 * 1. a row is not marked: a ledger row with `costKnown: false`, or a transcript row of a model in `unpricedModels`,
 *    reads as priced; or a priced row (`costKnown: true`, a model not listed, a ledger row from before #929 without
 *    the field) reads as unpriced;
 * 2. the totals lose it: the window's total, a bucket (a bar, the latest tile) or a provider row with an unpriced
 *    row in it reads as priced, or one without reads as unpriced; an unpriced row of no tokens at all (a synthetic id)
 *    marks anything;
 * 3. the words: an unpriced cost of nothing known reads $0.00 rather than unknown; one partly known reads as the
 *    whole sum rather than at least it (≥ $X); a priced cost reads otherwise than the page wrote it, $0.00 included;
 * 4. the budget: a provider with an unpriced row this month is not named, or one with an unpriced row only outside
 *    this month is;
 * 5. the hours (24 hours) lose what the days keep.
 */

const TODAY = new Date(2026, 11, 17, 12, 0);
const dayRow = (date: string, model: string, cost: number, input = 1000, output = 100) => ({
  date, tokensByModel: { [model]: input + output },
  breakdownByModel: { [model]: { input, output, cacheRead: 0, cacheWrite: 0 } },
  messagesByModel: { [model]: 1 }, costByModel: { [model]: cost },
});
const ledgerRow = (date: string, provider: string, model: string, costUSD: number, costKnown?: boolean, input = 600_000, output = 12_500) => ({
  date, provider, model, inputTokens: input, outputTokens: output, cachedReadTokens: 0, cachedWriteTokens: 0, costUSD, turns: 1,
  ...(costKnown === undefined ? {} : { costKnown }),
});

describe('rows (1)', () => {
  it('marks a ledger row whose turns have no known price, and a transcript row of a model with no price', () => {
    const rows = usageRows(
      [dayRow('2026-12-14', 'claude-opus-5', 2), dayRow('2026-12-14', 'kimi-k9', 0)],
      [ledgerRow('2026-12-17', 'opencode', 'mystery-coder-1', 0, false), ledgerRow('2026-12-17', 'codex', 'gpt-5.3-codex', 1.5, true), ledgerRow('2026-12-16', 'pi', 'old-model', 0.2)] as never,
      undefined,
      ['kimi-k9'],
    );
    const unpriced = Object.fromEntries(rows.map(r => [r.model, r.unpriced === true]));
    expect(unpriced).toEqual({ 'claude-opus-5': false, 'kimi-k9': true, 'mystery-coder-1': true, 'gpt-5.3-codex': false, 'old-model': false });
  });
});

describe('totals (2) and words (3)', () => {
  const window = usageWindow('daily', TODAY);
  const rows = usageRows(
    [dayRow('2026-12-14', 'claude-opus-5', 2, 1_000_000, 500_000), dayRow('2026-12-15', '<synthetic>', 0, 0, 0)],
    [ledgerRow('2026-12-17', 'opencode', 'mystery-coder-1', 0, false)] as never,
    undefined,
    ['<synthetic>'],
  );
  const totals = windowTotals(rows, window);

  it('carries a price not known to the window, the bucket and the provider that hold it, and nowhere else', () => {
    expect(totals.unpriced).toBe(true);
    const latest = totals.buckets[totals.buckets.length - 1];
    expect(latest.unpriced).toBe(true);
    expect(totals.buckets[totals.buckets.length - 4].unpriced).toBeFalsy();
    // The synthetic id of no tokens marks no bucket.
    expect(totals.buckets[totals.buckets.length - 3].unpriced).toBeFalsy();
    const byProvider = Object.fromEntries(totals.providers.map(p => [p.provider, p.unpriced === true]));
    expect(byProvider).toEqual({ claude: false, opencode: true });
  });

  it('writes unknown for nothing known, at least the sum for part of it, and the sum as before when all is priced', () => {
    expect(spendText(totals.cost, totals.unpriced)).toBe('≥ $2.00');
    const latest = totals.buckets[totals.buckets.length - 1];
    expect(spendText(latest.cost, latest.unpriced)).toBe('unknown');
    expect(spendText(0, false)).toBe('$0.00');
    expect(spendText(1234.5, undefined)).toBe('$1,234.50');
    expect(spendText(0, true)).toBe('unknown');
  });
});

describe('the budget (4)', () => {
  it('names the providers with a price not known this month, not those with one before it', () => {
    const rows = usageRows([], [
      ledgerRow('2026-12-02', 'opencode', 'mystery-coder-1', 0, false),
      ledgerRow('2026-11-28', 'pi', 'old-mystery', 0, false),
      ledgerRow('2026-12-03', 'codex', 'gpt-5.3-codex', 3, true),
    ] as never, undefined, []);
    expect([...unpricedThisMonth(rows, TODAY)]).toEqual(['opencode']);
  });
});

describe('the hours (5)', () => {
  it('marks the hours as the days', () => {
    const hour = new Date(2026, 11, 17, 11).getTime();
    const rows = usageHourRows(
      [{ hour, tokensByModel: { 'kimi-k9': 10 }, breakdownByModel: { 'kimi-k9': { input: 9, output: 1, cacheRead: 0, cacheWrite: 0 } }, messagesByModel: { 'kimi-k9': 1 }, costByModel: { 'kimi-k9': 0 } }] as never,
      [{ hour, provider: 'opencode', model: 'mystery-coder-1', inputTokens: 5, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, costUSD: 0, costKnown: false, turns: 1 }] as never,
      undefined,
      ['kimi-k9'],
    );
    expect(rows.map(r => r.unpriced === true)).toEqual([true, true]);
    const totals = windowTotals(rows, usageWindow('hourly', new Date(hour)));
    expect(totals.unpriced).toBe(true);
  });
});
