import { useEffect, useState, type ReactNode } from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui';
import { SettingsRow } from './SettingsRow';
import { RELEASE_TAG_URL } from './constants';
import { restartIntoUpdate, startUpdate, useUpdateFlow } from '@/hooks/useUpdateFlow';

/** What the check itself says; a version that is out is the shared flow's (useUpdateFlow), the sidebar's line's too. */
type CheckState = 'idle' | 'checking' | 'up-to-date' | 'error';

const clock = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/**
 * The Tars version and its update, in one row of General › Updates (frames 5.02 and 5.05 to 5.08 of
 * design/settings-1812/c5-general.pen). The row itself says where the update is, and never opens a window:
 * out (Update to x.y.z), downloading in %, stopped with its reason (Retry), ready (Restart to update).
 * The state sits in the row, right of the label, never under it, and is the sidebar's line's own.
 */
export function UpdateRow() {
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const flow = useUpdateFlow(s => s.flow);
  const [check, setCheck] = useState<CheckState>('idle');
  const [error, setError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);

  useEffect(() => {
    window.electronAPI?.app?.getVersion().then(r => setAppVersion(r?.version ?? null)).catch(() => {});
  }, []);

  useEffect(() => window.electronAPI?.updates?.onUpdateNotAvailable(() => {
    setCheck('up-to-date');
    setCheckedAt(clock(new Date()));
  }), []);

  const failed = (why: string) => { setCheck('error'); setError(why); };
  const checkNow = async () => {
    if (!window.electronAPI?.updates) return;
    setCheck('checking');
    setError(null);
    try {
      const result = await window.electronAPI.updates.check();
      // electron-updater cannot check an unpacked app: a development run says so in the row.
      if (result?.devMode) failed('only a packaged Tars can update');
      else if (result?.error) failed('github.com did not answer');
    } catch (err) {
      failed(err instanceof Error ? err.message : 'the check failed');
    }
  };

  const version = appVersion || '...';
  const state = flow?.at ?? check;
  const latest = flow?.version ?? '';
  const percent = flow?.percent ?? 0;
  // electron-updater's event names no release page (update-checker.ts): its tag's page, v<version>, is the same one.
  const releaseUrl = flow?.releasePage || `${RELEASE_TAG_URL}${latest}`;
  const whatsNew = <Button size="sm" onClick={() => window.electronAPI?.updates?.openExternal(releaseUrl)}>{"What's new"}</Button>;

  // The state, said in the row beside its button (series 2 of the owner's answers: nothing under a label).
  let line: { text: string; tone: string; title?: string } | null = null;
  let control: ReactNode = null;
  switch (state) {
    case 'checking':
      control = <Button size="sm" disabled><RefreshCw className="w-3 h-3" />Check now</Button>;
      break;
    case 'up-to-date':
      line = { text: 'Up to date', tone: 'text-text-muted', title: checkedAt ? `checked ${checkedAt}` : undefined };
      break;
    case 'available':
      control = (
        <div className="flex items-center gap-2">
          {whatsNew}
          <Button size="sm" variant="primary" onClick={startUpdate}>{flow?.downloadPage ? 'Open the download page' : `Update to ${latest}`}</Button>
        </div>
      );
      break;
    case 'downloading':
      line = { text: `${percent}%`, tone: 'font-mono text-text-secondary' };
      break;
    case 'ready':
      control = <Button size="sm" variant="primary" onClick={restartIntoUpdate}>Restart to update</Button>;
      break;
    case 'restarting':
      control = <Button size="sm" variant="primary" busy busyLabel="Restarting">Restart to update</Button>;
      break;
    case 'refused':
      line = { text: 'Tars could not replace itself', tone: 'text-status-error' };
      // The release's page has the installer: the way out when Tars cannot replace itself.
      control = (
        <div className="flex items-center gap-2">
          {whatsNew}
          <Button size="sm" onClick={restartIntoUpdate}><RotateCcw className="w-3 h-3" />Retry</Button>
        </div>
      );
      break;
    case 'stopped':
    case 'error':
      line = { text: (flow ? flow.reason : error) || 'the update failed', tone: 'text-status-error' };
      control = <Button size="sm" onClick={flow ? startUpdate : checkNow}><RotateCcw className="w-3 h-3" />Retry</Button>;
      break;
  }
  if (!control) control = <Button size="sm" onClick={checkNow}><RefreshCw className="w-3 h-3" />Check now</Button>;
  if (state === 'downloading') control = null;

  return (
    <SettingsRow
      label={`Tars ${version}`}
      control={
        <div className="min-w-0 flex items-center justify-end gap-3">
          {state === 'downloading' && (
            <span className="block h-[2px] w-[120px] shrink-0 bg-border">
              <span className="block h-full bg-primary" style={{ width: `${percent}%` }} />
            </span>
          )}
          {line && (
            <span data-update-line={state} title={line.title ?? line.text} className={`min-w-0 truncate text-[11.5px] ${line.tone}`}>
              {line.text}
            </span>
          )}
          {control && <div className="shrink-0">{control}</div>}
        </div>
      }
    />
  );
}
