import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ReactNode } from 'react';
import { mount, settle, elements, type Mount } from './hook-runtime';
import { SessionRecordingSection } from '../../src/components/Settings/SessionRecordingSection';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * How Settings reads the recording's state while recording works and changes come one after the other. Written before
 * the code. How it can fail:
 * 1. a change starts a reading beside the one that is out;
 * 2. several changes during a reading are each read after it, or none is, and the last change is never shown;
 * 3. the oldest answer lands last and stays on the screen;
 * 4. the uploader's 10 s look goes beside a reading, or stops;
 * 5. a reading that fails keeps the next ones from starting;
 * 6. a switch pressed while a reading is out goes back to what it was, main saying nothing of that change.
 */
type Answer = { record: boolean };
let out: Array<{ answer: (a: Answer) => void; fail: () => void }>;
let most: number;
let changed: () => void;
let view: Mount<ReactNode> | null = null;

const reading = () => out.length;
const recordSwitch = () => {
  const row = elements(view!.result).find(e => e.props.label === 'Record sessions')!;
  return row.props.control as { props: { enabled: boolean; disabled: boolean; onChange: () => void } };
};
let asked: number;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  out = []; most = 0; asked = 0;
  const settings = () => new Promise<Answer>((resolve, reject) => {
    asked++;
    const mine = {
      answer: (a: Answer) => { out.splice(out.indexOf(mine), 1); resolve(a); },
      fail: () => { out.splice(out.indexOf(mine), 1); reject(new Error('no answer')); },
    };
    out.push(mine);
    most = Math.max(most, out.length);
  });
  vi.stubGlobal('window', { electronAPI: { traces: {
    settings,
    uploadState: async () => ({}),
    setSettings: async (patch: Answer) => ({ ok: true, settings: patch }),
    onChanged: (cb: () => void) => { changed = cb; return () => undefined; },
  } } });
  view = mount(() => SessionRecordingSection());
  await settle();
});
afterEach(() => { view?.unmount(); view = null; vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('the recording read while it changes', () => {
  it('reads one at a time (1), once more for all the changes meanwhile (2), and shows the last answer (3)', async () => {
    changed(); changed(); changed();
    await settle();
    expect(asked).toBe(1);
    out[0].answer({ record: false });
    await settle();
    expect(asked).toBe(2);
    out[0].answer({ record: true });
    await settle();
    expect([asked, most, reading()]).toEqual([2, 1, 0]);
    expect(recordSwitch().props.enabled).toBe(true);
  });

  it('looks every 10 s, never beside a reading (4)', async () => {
    vi.advanceTimersByTime(20_000);
    await settle();
    expect(asked).toBe(1);
    out[0].answer({ record: false });
    await settle();
    out[0].answer({ record: false });
    await settle();
    vi.advanceTimersByTime(10_000);
    await settle();
    expect([asked, most]).toEqual([3, 1]);
  });

  it('reads again after one that failed (5)', async () => {
    changed();
    out[0].fail();
    await settle();
    out[0].answer({ record: true });
    await settle();
    expect(recordSwitch().props.enabled).toBe(true);
  });

  it('keeps a switch pressed while a reading was out (6)', async () => {
    out[0].answer({ record: false });
    await settle();
    changed();
    await settle();
    recordSwitch().props.onChange();
    await settle();
    out[0].answer({ record: false });
    await settle();
    out[0].answer({ record: true });
    await settle();
    expect([recordSwitch().props.enabled, reading()]).toEqual([true, 0]);
  });
});
