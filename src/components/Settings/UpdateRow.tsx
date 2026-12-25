import { useEffect, useState, type ReactNode } from 'react';
import { RefreshCw, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui';
import { SettingsRow } from './SettingsRow';
import { RELEASE_TAG_URL } from './constants';

interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  noFileFor?: string;
  downloadUrl?: string;
  releaseUrl?: string;
}

type UpdateState = 'idle' | 'checking' | 'up-to-date' | 'no-file' | 'update-available' | 'downloading' | 'downloaded' | 'check-failed' | 'error';

const clock = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/**
 * The Tars version and its update, in one row of General › Updates (frames 5.02 and 5.05 to 5.08 of
 * design/settings-1812/c5-general.pen). The row itself says where the update is, and never opens a window:
 * out (Update to x.y.z), out with no file for this system, downloading in %, stopped with its reason (Retry), ready (Restart to update).
 * The state sits in the row, right of the label, never under it. The logic is System's update checker as it was.
 */
export function UpdateRow() {
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [state, setState] = useState<UpdateState>('idle');
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [percent, setPercent] = useState(0);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);

  useEffect(() => {
    window.electronAPI?.app?.getVersion().then(r => setAppVersion(r?.version ?? null)).catch(() => {});
  }, []);

  useEffect(() => {
    const updates = window.electronAPI?.updates;
    if (!updates) return;
    const unsubs: (() => void)[] = [];
    if (updates.onDownloadProgress) unsubs.push(updates.onDownloadProgress(p => setPercent(p.percent)));
    if (updates.onUpdateDownloaded) unsubs.push(updates.onUpdateDownloaded(() => setState('downloaded')));
    if (updates.onUpdateError) unsubs.push(updates.onUpdateError(err => { setState('error'); setError(err); }));
    if (updates.onUpdateAvailable) {
      unsubs.push(updates.onUpdateAvailable(available => {
        if (!available.hasUpdate) return;
        setInfo(available);
        setState('update-available');
        setCheckedAt(clock(new Date()));
      }));
    }
    if (updates.onUpdateNotAvailable) {
      unsubs.push(updates.onUpdateNotAvailable(available => {
        setInfo({ currentVersion: available.currentVersion, latestVersion: available.latestVersion, hasUpdate: false, noFileFor: available.noFileFor });
        setState(available.noFileFor ? 'no-file' : 'up-to-date');
        setCheckedAt(clock(new Date()));
      }));
    }
    // A check that failed is said over "Up to date", which is not known any more, and over a row that says nothing yet:
    // an update found, or on its way, is still there.
    if (updates.onUpdateCheckFailed) {
      unsubs.push(updates.onUpdateCheckFailed(() => setState(s => (s === 'idle' || s === 'checking' || s === 'up-to-date' ? 'check-failed' : s))));
    }
    // The automatic check may have failed before this row was there.
    updates.lastCheckFailed?.().then(failed => { if (failed) setState(s => (s === 'idle' ? 'check-failed' : s)); }).catch(() => {});
    return () => unsubs.forEach(fn => fn());
  }, []);

  const check = async () => {
    if (!window.electronAPI?.updates) return;
    setState('checking');
    setError(null);
    try {
      const result = await window.electronAPI.updates.check();
      // electron-updater cannot check an unpacked app: a development run says so in the row.
      if (result?.devMode) {
        setState('error');
        setError('only a packaged Tars can update');
      }
    } catch (err) {
      setState('error');
      setError(err instanceof Error ? err.message : 'the check failed');
    }
  };

  // An old release has no in-app download: its page opens instead (the fallback the checker reports).
  const fallback = !!info?.downloadUrl;
  const download = () => {
    if (fallback && info?.downloadUrl) {
      window.electronAPI?.updates?.openExternal(info.downloadUrl);
      return;
    }
    if (!window.electronAPI?.updates?.download) return;
    setState('downloading');
    setPercent(0);
    window.electronAPI.updates.download();
  };
  // A stopped download is retried as a download when the version was known, else as a new check.
  const retry = () => (info?.hasUpdate ? download() : check());

  const version = appVersion || info?.currentVersion || '...';
  const latest = info?.latestVersion ?? '';
  // electron-updater's event names no release page (update-checker.ts): its tag's page, v<version>, is the same one.
  const releaseUrl = info?.releaseUrl || (latest ? `${RELEASE_TAG_URL}${latest}` : '');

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
    case 'no-file':
      line = { text: `${latest} is out, with no ${info?.noFileFor} file`, tone: 'text-text-muted' };
      break;
    case 'update-available':
      control = (
        <div className="flex items-center gap-2">
          {releaseUrl && (
            <Button size="sm" onClick={() => window.electronAPI?.updates?.openExternal(releaseUrl)}>{"What's new"}</Button>
          )}
          <Button size="sm" variant="primary" onClick={download}>{fallback ? 'Open the download page' : `Update to ${latest}`}</Button>
        </div>
      );
      break;
    case 'downloading':
      line = { text: `${percent.toFixed(0)}%`, tone: 'font-mono text-text-secondary' };
      break;
    case 'downloaded':
      control = <Button size="sm" variant="primary" onClick={() => window.electronAPI?.updates?.quitAndInstall()}>Restart to update</Button>;
      break;
    case 'check-failed':
      line = { text: 'the check failed', tone: 'text-status-error' };
      control = <Button size="sm" onClick={check}><RotateCcw className="w-3 h-3" />Retry</Button>;
      break;
    case 'error':
      line = { text: error || 'the update failed', tone: 'text-status-error' };
      control = <Button size="sm" onClick={retry}><RotateCcw className="w-3 h-3" />Retry</Button>;
      break;
  }
  if (!control) control = <Button size="sm" onClick={check}><RefreshCw className="w-3 h-3" />Check now</Button>;
  if (state === 'downloading') control = null;

  return (
    <SettingsRow
      label={`Tars ${version}`}
      control={
        <div className="min-w-0 flex items-center justify-end gap-3">
          {state === 'downloading' && (
            <span className="block h-[2px] w-[120px] shrink-0 bg-border">
              <span className="block h-full bg-primary" style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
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
