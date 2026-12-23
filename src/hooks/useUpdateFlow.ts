import { create } from 'zustand';
import { nextUpdate, updateReason, type UpdateEvent, type UpdateFlow } from '@/lib/update-flow';

/** The update, shared: the sidebar's line and Settings' row show and move the same one. */
export const useUpdateFlow = create<{ flow: UpdateFlow | null }>(() => ({ flow: null }));

const flowNow = () => useUpdateFlow.getState().flow;
const say = (event: UpdateEvent) => useUpdateFlow.setState(s => ({ flow: nextUpdate(s.flow, event) }));

/** Follows what main says of updates, from the window's start to its end (ClientLayout). */
export function followUpdates(): () => void {
  const updates = window.electronAPI?.updates;
  if (!updates) return () => {};
  const stops = [
    updates.onUpdateAvailable(info => {
      if (info.hasUpdate) say({ type: 'offered', version: info.latestVersion, downloadPage: info.downloadUrl, releasePage: info.releaseUrl });
    }),
    updates.onUpdateNotAvailable(() => say({ type: 'current' })),
    updates.onDownloadProgress(({ percent }) => say({ type: 'progress', percent })),
    updates.onUpdateDownloaded(() => say({ type: 'downloaded' })),
    updates.onUpdateError(error => say({ type: 'stopped', reason: updateReason(error) })),
  ];
  return () => stops.forEach(stop => stop());
}

/** Downloads the update, or opens its page when the app cannot download it. */
export async function startUpdate(): Promise<void> {
  const flow = flowNow();
  const updates = window.electronAPI?.updates;
  if (!updates || (flow?.at !== 'available' && flow?.at !== 'stopped')) return;
  if (flow.downloadPage) {
    void updates.openExternal(flow.downloadPage);
    return;
  }
  say({ type: 'start' });
  // A download that fails says so here only: main sends no event for it.
  try {
    await updates.download();
  } catch (error) {
    say({ type: 'stopped', reason: updateReason(error) });
  }
}

/** How long a restart may take to end this window before it is said to have failed. */
const RESTART_MS = 8000;

/** Restarts into the update. A restart that works ends this process: anything that runs after it means it did not. */
export async function restartIntoUpdate(): Promise<void> {
  const updates = window.electronAPI?.updates;
  if (!updates) return;
  say({ type: 'restart' });
  const late = setTimeout(() => say({ type: 'refused' }), RESTART_MS);
  const answer = await updates.quitAndInstall().catch(() => ({ started: false }));
  if (answer.started) return;
  clearTimeout(late);
  say({ type: 'refused' });
}
