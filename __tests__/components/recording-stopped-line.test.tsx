import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { deferred, elements, mount, settle, textOf, type Mount } from './hook-runtime';
import { SessionRecordingSection } from '../../src/components/Settings/SessionRecordingSection';
import { SessionsView } from '../../src/components/Traces/SessionsView';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
vi.mock('../../src/hooks/useElectron', () => ({ useElectronAgents: () => ({ agents: [] }) }));
vi.mock('../../src/hooks/useEndpoints', () => ({ useEndpoints: () => ({ endpoints: [] }) }));

/**
 * What the window says while Tars records nothing because the disk is nearly full (BAC-1118): on the Traces page, in
 * place of « recording on », and under « Record sessions » in Settings, General.
 *
 * Every way it can fail, written before the code (2026-12-26):
 * S1. Opened during a stop, the page says « recording on », or Settings says nothing.
 * S2. The stop comes while the page is open, and it goes on saying « recording on »; or recording is back, and it still
 *     says stopped.
 * S3. The words are not the ones decided, or are cut before their end, or are in the ink of what works.
 * S4. The Traces page with no session yet still says « recording on ».
 * S5. Somebody who turned recording off is told that it stopped for the disk.
 * S6. The answer asked at the opening lands after a change, and puts back what was true before it.
 * S7. The state cannot be read: the page breaks, or says stopped without knowing.
 * S8. In Settings, a change refused is hidden by the stop.
 */

const STOPPED = 'Recording stopped: less than 5 GB is free on this disk. It is back by itself at 6 GB.';
type State = { paused: boolean };
let view: Mount<ReactNode> | null = null;
let told: (state: State) => void;

/** The window's traces channel, recording `record`, with `sessions` kept, its state answered by `state`. */
async function open(what: 'traces' | 'settings', { record = true, sessions = 3, state }: { record?: boolean; sessions?: number; state: () => Promise<State> }) {
  vi.stubGlobal('window', { electronAPI: { traces: {
    settings: async () => ({ record, uploadUrl: '' }),
    setSettings: async () => ({ ok: false, error: 'the disk is full' }),
    uploadState: async () => ({ configured: false, registered: false, sentSessions: 0 }),
    stats: async () => ({ sessions, bytes: 0 }),
    list: async () => ({ sessions: [], totals: { count: sessions, bytes: 0 } }),
    onChanged: () => () => undefined,
    recordingState: state,
    onRecordingState: (cb: (s: State) => void) => { told = cb; return () => undefined; },
  } } });
  view = mount(() => (what === 'traces' ? SessionsView({ onOpen: () => undefined, onRecording: () => undefined }) : SessionRecordingSection()) as ReactNode);
  await settle();
}

const under = (mark: string) => elements(view!.result).filter(el => mark in el.props);
/** What the Traces page says of recording: its words, their tone, whether they are read whole. */
const line = () => elements(under('data-traces-recording')).filter(el => 'word' in el.props)
  .map(el => ({ word: el.props.word, tone: el.props.tone, wrap: el.props.wrap === true }));
const empty = () => under('data-traces-empty-line').map(el => elements(el).map(e => e.props.word).find(Boolean) ?? textOf(el));
const row = () => elements(view!.result).find(el => el.props.label === 'Record sessions')!;
/** What stands under « Record sessions »: its words, their tone, whether they are read whole. */
const underRecord = () => elements(row().props.description).filter(el => 'data-record-value' in el.props)
  .map(el => ({ text: el.props.text, tone: el.props.tone, wrap: row().props.wrap === true }));

const says = (state: State) => async () => state;
const WHOLE = { tone: 'waiting', wrap: true };

afterEach(() => { view?.unmount(); view = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('recording stopped for the disk, on the Traces page', () => {
  it('S1, S3. says so when it opens, in place of « recording on »', async () => {
    await open('traces', { state: says({ paused: true }) });
    expect(line()).toEqual([{ word: STOPPED, ...WHOLE }]);
  });

  it('S2. follows the stop and the return while it is open', async () => {
    await open('traces', { state: says({ paused: false }) });
    expect(line()).toEqual([{ word: 'recording on · not shared', tone: 'running', wrap: false }]);
    told({ paused: true });
    await settle();
    expect(line()).toEqual([{ word: STOPPED, ...WHOLE }]);
    told({ paused: false });
    await settle();
    expect(line().map(l => l.word)).toEqual(['recording on · not shared']);
  });

  it('S4. says so with no session yet', async () => {
    await open('traces', { sessions: 0, state: says({ paused: true }) });
    expect(empty()).toEqual([STOPPED]);
    told({ paused: false });
    await settle();
    expect(empty()).toEqual([expect.stringMatching(/^recording on/)]);
  });

  it('S5. says « recording off » to somebody who turned it off', async () => {
    await open('traces', { record: false, state: says({ paused: true }) });
    expect(line().map(l => l.word)).toEqual(['recording off · not shared']);
  });

  it('S6. keeps a change told before the first answer', async () => {
    const first = deferred<State>();
    await open('traces', { state: () => first.promise });
    told({ paused: true });
    first.resolve({ paused: false });
    await settle();
    expect(line().map(l => l.word)).toEqual([STOPPED]);
  });

  it('S7. does not say stopped when it cannot be read, and still hears the stop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await open('traces', { state: async () => { throw new Error('no answer'); } });
    expect(line().map(l => l.word)).toEqual(['recording on · not shared']);
    told({ paused: true });
    await settle();
    expect(line().map(l => l.word)).toEqual([STOPPED]);
  });
});

describe('recording stopped for the disk, in Settings', () => {
  it('S1, S2, S3. says so under « Record sessions », the switch still on, until it is back', async () => {
    await open('settings', { state: says({ paused: true }) });
    expect(underRecord()).toEqual([{ text: STOPPED, ...WHOLE }]);
    expect((row().props.control as { props: { enabled: boolean } }).props.enabled).toBe(true);
    told({ paused: false });
    await settle();
    expect(underRecord()).toEqual([]);
  });

  it('S5. says nothing under a switch that is off', async () => {
    await open('settings', { record: false, state: says({ paused: true }) });
    expect(underRecord()).toEqual([]);
  });

  it('S8. says a change refused first', async () => {
    await open('settings', { state: says({ paused: true }) });
    (row().props.control as { props: { onChange: () => void } }).props.onChange();
    await settle();
    expect(underRecord().map(v => v.text)).toEqual(['not changed · the disk is full']);
  });
});
