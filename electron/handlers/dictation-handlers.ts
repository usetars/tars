import * as path from 'path';
import { DATA_DIR } from '../constants';
import { freeSpace } from '../core/disk-space';
import type { Caller } from '../host/engine-host';
import { emit } from '../host/events';
import { host } from '../host/host';
import { readCatalog } from '../services/dictation/catalog';
import { createModelsStore, type ModelsStore } from '../services/dictation/models-store';

/**
 * The dictation models' IPC (3.0.0, FRO-851), and the only way to them. A download, a repair, a cancel or a removal is
 * the owner's click in Tars's main window: each is refused from anywhere else, and no API route, MCP tool, message or
 * start of Tars reaches them (__tests__/electron/dictation-boundary.test.ts).
 *
 * The models are in Tars's own data folder, which no agent is handed. Nothing is read or made before the window asks.
 */
let opened: ModelsStore | undefined;

function store(): ModelsStore {
  if (opened) return opened;
  const { userData } = host().paths;
  const made = createModelsStore({
    root: path.join(userData, 'dictation-models'),
    notUnder: DATA_DIR,
    catalog: readCatalog(process.env, host().isPackaged),
    download: (url, ask) => host().download(url, ask),
    freeBytes: () => freeSpace(userData),
    say: (id, state) => emit('dictation:state', [{ id, state }], 'main'),
  });
  // What is being fetched lets go of its files, and is taken up again at the next click.
  host().onQuit(() => made.stop());
  opened = made;
  return made;
}

export function registerDictationHandlers(): void {
  const fromWindow = (e: Caller): boolean => host().fromOwner(e);
  const refused = { ok: false as const, reason: 'Only your click in Tars\'s window does this.' };

  host().handle('dictation:catalog', () => store().list());
  host().handle('dictation:download', (e, id: unknown) => (fromWindow(e) ? store().download(id) : refused));
  host().handle('dictation:repair', (e, id: unknown) => (fromWindow(e) ? store().repair(id) : refused));
  host().handle('dictation:cancel', (e, id: unknown) => (fromWindow(e) ? store().cancel(id) : { ok: false }));
  host().handle('dictation:remove', (e, id: unknown) => (fromWindow(e) ? store().remove(id) : refused));
}
