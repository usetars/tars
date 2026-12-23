// A stand-in of the dictation engine, for the window's specs: the channels of the contract (dictation:catalog, download,
// cancel, remove, repair, and the event dictation:state), answered in the test's own main process. No model, no file, no
// request: the spec says each state itself.
//
// The preload has no `electronAPI.dictation` until the engine brings it. Until then a preload registered on the test's
// session, which runs before Tars's own, adds the five calls and the event to what Tars exposes. Where Tars exposes them
// itself, nothing is added, and only the answers are the stand-in's.
import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import type { DictationModelState, DictationModelView } from '../src/lib/dictation';

const PRELOAD = `
const { contextBridge, ipcRenderer } = require('electron');
const expose = contextBridge.exposeInMainWorld;
const ask = (channel) => (...args) => ipcRenderer.invoke('dictation:' + channel, ...args);
const dictation = {
  catalog: ask('catalog'), download: ask('download'), cancel: ask('cancel'), remove: ask('remove'), repair: ask('repair'),
  onState: (cb) => {
    const heard = (_event, said) => cb(said);
    ipcRenderer.on('dictation:state', heard);
    return () => ipcRenderer.removeListener('dictation:state', heard);
  },
};
contextBridge.exposeInMainWorld = (name, api) => expose.call(contextBridge, name, name === 'electronAPI' && !api.dictation ? { ...api, dictation } : api);
`;

type Answer = { ok: boolean; reason?: string };
interface StandIn {
  models: DictationModelView[];
  /** Every call but the catalog's, in order: `download whisper-base`. */
  calls: string[];
  /** What the next call answers, by the call's own words, in place of what the engine would do. */
  answers: Record<string, Answer>;
  /** The calls whose answer waits for `release`, by the call's own words, `catalog` among them. */
  held: string[];
  waiting: Array<{ call: string; go: () => void }>;
  catalogFails: boolean;
}

/** Puts the stand-in in the app. The window sees it at its next load. */
export async function dictationStandIn(app: ElectronApplication, home: string, models: DictationModelView[]): Promise<void> {
  const file = path.join(home, 'dictation-preload.js');
  fs.writeFileSync(file, PRELOAD);
  await app.evaluate(({ BrowserWindow, ipcMain }, given) => {
    const it: StandIn = { models: given.models, calls: [], answers: {}, held: [], waiting: [], catalogFails: false };
    (globalThis as unknown as { dictationStandIn: StandIn }).dictationStandIn = it;
    BrowserWindow.getAllWindows()[0].webContents.session.registerPreloadScript({ type: 'frame', filePath: given.file });
    const say = (id: string, state: DictationModelState) => {
      it.models = it.models.map(m => (m.id === id ? { ...m, state } : m));
      for (const w of BrowserWindow.getAllWindows()) w.webContents.send('dictation:state', { id, state });
    };
    const held = async <T>(call: string, answer: T): Promise<T> => {
      if (it.held.includes(call)) await new Promise<void>(go => it.waiting.push({ call, go }));
      return answer;
    };
    const on = (channel: string, run: (id: string) => Answer) => {
      ipcMain.removeHandler(`dictation:${channel}`);
      ipcMain.handle(`dictation:${channel}`, (_event, id: string) => {
        const call = `${channel} ${id}`;
        it.calls.push(call);
        const told = it.answers[call];
        delete it.answers[call];
        return held(call, told ?? run(id));
      });
    };
    ipcMain.removeHandler('dictation:catalog');
    ipcMain.handle('dictation:catalog', () => {
      if (it.catalogFails) throw new Error('the models could not be read');
      return held('catalog', it.models);
    });
    on('download', (id) => {
      const other = it.models.find(m => m.id !== id && m.state.kind === 'downloading');
      if (other) return { ok: false, reason: `${other.name} is downloading. One model downloads at a time.` };
      say(id, { kind: 'downloading', received: 0, total: it.models.find(m => m.id === id)!.sizeBytes });
      return { ok: true };
    });
    on('cancel', (id) => { say(id, { kind: 'absent' }); return { ok: true }; });
    on('remove', (id) => { say(id, { kind: 'absent' }); return { ok: true }; });
    on('repair', (id) => { say(id, { kind: 'verifying' }); return { ok: true }; });
  }, { models, file });
}

/** The engine says a model's state, as it does when something moves. */
export const engineSays = (app: ElectronApplication, id: string, state: DictationModelState) => app.evaluate(({ BrowserWindow }, said) => {
  const it = (globalThis as unknown as { dictationStandIn: StandIn }).dictationStandIn;
  it.models = it.models.map(m => (m.id === said.id ? { ...m, state: said.state } : m));
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send('dictation:state', said);
}, { id, state });

/** What the stand-in does next: an answer to give, a call to hold, the catalog that cannot be read. */
export const engineWill = (app: ElectronApplication, next: Partial<Pick<StandIn, 'answers' | 'held' | 'catalogFails'>>) => app.evaluate((_e, change) => {
  Object.assign((globalThis as unknown as { dictationStandIn: StandIn }).dictationStandIn, change);
}, next);

/** Lets the held calls answer, and holds no more. Returns the calls that were waiting. */
export const release = (app: ElectronApplication) => app.evaluate(() => {
  const it = (globalThis as unknown as { dictationStandIn: StandIn }).dictationStandIn;
  it.held = [];
  return it.waiting.splice(0).map(w => { w.go(); return w.call; });
});

export const waitingCalls = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { dictationStandIn: StandIn }).dictationStandIn.waiting.map(w => w.call));

/** What the window asked of the engine, the catalog left out. */
export const engineCalls = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { dictationStandIn: StandIn }).dictationStandIn.calls);
