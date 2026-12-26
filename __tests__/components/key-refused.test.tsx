import { describe, it, expect, vi, afterEach } from 'vitest';
import { deferred, elements, mount, ofType, settle, textOf, type Mount } from './hook-runtime';
import { SecretRow } from '../../src/components/Settings/SecretRow';
import { SettingsRow } from '../../src/components/Settings/SettingsRow';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * A key its service refuses, as Settings says it (2.1.3): "key refused" where "a key is set" stood.
 *
 * How it fails, written before the code (2026-12-26):
 * 1. A key no address takes goes on reading "a key is set".
 * 2. A key that is taken, or that nobody answered for (offline, an error, an older main), reads refused.
 * 3. A key replaced keeps the last one's refusal, is not asked about, or takes the late answer about the last one.
 * 4. A row that did not ask for it, or that holds no key, asks main.
 */

type Answer = { state: 'accepted' | 'refused' | 'unknown' };
type El = { type: unknown; props: Record<string, unknown> };
const g = globalThis as unknown as { window?: unknown };
let row: Mount<unknown> | null = null;
afterEach(() => { row?.unmount(); row = null; delete g.window; });

function secretRow(check: ((field: string) => Promise<Answer>) | undefined, { set = true, asks = true } = {}) {
  g.window = { electronAPI: { secrets: { set: vi.fn(async () => ({ success: true, set: true })), check } } };
  row = mount(() => SecretRow({ field: 'qwenApiKey', label: 'API key', set, check: asks, clearWarning: 'Clear?', onChanged: () => {} }));
  const control = () => (ofType(row!.result, SettingsRow)[0] as unknown as El).props.control;
  const said = () => textOf(control() as never);
  const button = (label: string) => elements(control()).find(el => textOf(el.props.children as never) === label && typeof el.props.onClick === 'function') as unknown as El;
  const replace = async (key: string) => {
    (button('replace').props.onClick as () => void)();
    (elements(control()).find(el => el.props['aria-label'] === 'API key')!.props.onChange as (e: unknown) => void)({ target: { value: key } });
    (ofType(control(), 'form')[0].props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
    await settle();
  };
  return { said, replace };
}

describe('a key its service refuses', () => {
  it('1. is said to be refused, and no longer set', async () => {
    const check = vi.fn(async (): Promise<Answer> => ({ state: 'refused' }));
    const r = secretRow(check);
    await settle();
    expect(check.mock.calls).toEqual([['qwenApiKey']]);
    expect(r.said()).toContain('key refused');
    expect(r.said()).not.toContain('a key is set');
  });

  it.each([
    ['taken', async (): Promise<Answer> => ({ state: 'accepted' })],
    ['not known', async (): Promise<Answer> => ({ state: 'unknown' })],
    ['a question that failed', async (): Promise<Answer> => { throw new Error('no handler'); }],
  ])('2. %s: a key is set, and nothing more', async (_what, answer) => {
    const r = secretRow(vi.fn(answer));
    await settle();
    expect(r.said()).toContain('a key is set');
    expect(r.said()).not.toContain('refused');
  });

  it('2. a bridge without the question reads as before', async () => {
    const r = secretRow(undefined);
    await settle();
    expect(r.said()).toContain('a key is set');
  });

  it('3. a key replaced is asked about again, and the late answer about the last one is dropped', async () => {
    const answers = [deferred<Answer>(), deferred<Answer>()];
    let asked = 0;
    const r = secretRow(vi.fn(() => answers[asked++].promise));
    await settle();
    await r.replace('another');
    expect(asked).toBe(2);
    answers[1].resolve({ state: 'accepted' });
    await settle();
    answers[0].resolve({ state: 'refused' });
    await settle();
    expect(r.said()).toContain('a key is set');
    expect(r.said()).not.toContain('refused');
  });

  it('3. a refusal goes with the key it was about', async () => {
    let state: Answer['state'] = 'refused';
    const pending = deferred<Answer>();
    const r = secretRow(vi.fn(async () => (state === 'refused' ? { state } : pending.promise)));
    await settle();
    expect(r.said()).toContain('key refused');
    state = 'accepted';
    await r.replace('another');
    // Not answered yet: nothing is known of the new one.
    expect(r.said()).toContain('a key is set');
    pending.resolve({ state: 'accepted' });
  });

  it('4. no question for a row that holds no key, or did not ask for it', async () => {
    const check = vi.fn(async (): Promise<Answer> => ({ state: 'refused' }));
    secretRow(check, { set: false });
    await settle();
    row?.unmount();
    const r = secretRow(check, { asks: false });
    await settle();
    expect(check).not.toHaveBeenCalled();
    expect(r.said()).toContain('a key is set');
  });
});
