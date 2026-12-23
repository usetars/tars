'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch, RefreshCw } from 'lucide-react';
import { LoadingPanel } from '@/components/ui';
import { ipcReason } from '@/lib/ipc-error';
import type { RepoSummary } from '@/types/electron';

const LETTER: Record<string, { letter: string; ink: string }> = {
  new: { letter: 'N', ink: 'text-success' },
  added: { letter: 'A', ink: 'text-success' },
  deleted: { letter: 'D', ink: 'text-danger' },
  renamed: { letter: 'R', ink: 'text-warning' },
};
const CHANGED = { letter: 'M', ink: 'text-warning' };

/** Git in an agent's detail: its branch and how far it is ahead, what is not committed, and the last commits. */
export function DetailGit({ folder }: { folder: string }) {
  const [summary, setSummary] = useState<RepoSummary | null>(null);
  const [ahead, setAhead] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [reading, setReading] = useState(true);
  const [commitsShown, setCommitsShown] = useState(true);
  const asked = useRef(0);

  const read = useCallback(async () => {
    const turn = ++asked.current;
    setReading(true);
    try {
      const review = window.electronAPI?.review;
      const [repo, diff] = await Promise.all([review?.repo(folder), review?.diff(folder, undefined, { listOnly: true })]);
      if (turn !== asked.current) return;
      setSummary(repo?.success ? repo.summary ?? null : null);
      setProblem(repo?.success ? null : repo?.error || 'the app did not answer');
      const base = diff?.success ? diff.diff : undefined;
      setAhead(base?.baseBranch && base.ahead > 0 ? `${base.ahead} ahead of ${base.baseBranch}` : '');
    } catch (error) {
      if (turn !== asked.current) return;
      setSummary(null);
      setProblem(ipcReason(error, 'the call failed'));
    }
    setReading(false);
  }, [folder]);
  useEffect(() => { void read(); }, [read]);

  if (!summary) {
    return reading
      ? <LoadingPanel what="Reading its repository" />
      : <p role="alert" className="text-[13.5px] text-text-secondary [overflow-wrap:anywhere]">Not read: {problem?.replace(/[.\s]+$/, '')}.</p>;
  }
  const added = summary.status.filter(file => file.status === 'new' || file.status === 'added').length;
  const modified = summary.status.length - added;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2 h-8">
        <GitBranch aria-hidden className="w-3.5 h-3.5 shrink-0 text-text-muted" />
        <span className="min-w-0 truncate font-mono text-[12.5px] text-foreground" title={summary.branch}>{summary.branch}</span>
        <span className="flex-1 min-w-0 truncate font-mono text-[12px] text-text-muted">{ahead}</span>
        <button type="button" aria-label="Read again" aria-busy={reading} onClick={() => void read()} className="w-8 h-8 shrink-0 flex items-center justify-center text-text-muted hover:text-foreground hover:bg-secondary transition-colors">
          <RefreshCw aria-hidden className={`w-3.5 h-3.5 ${reading ? 'motion-safe:animate-spin' : ''}`} />
        </button>
      </div>

      <section aria-label="Changes" className="flex flex-col gap-2.5">
        <h3 className="flex items-baseline gap-2.5 text-[14.5px] font-semibold text-foreground">
          Changes{' '}
          {added > 0 && <span className="font-mono text-[12px] font-normal text-success">{`+${added} new`}</span>}{' '}
          {modified > 0 && <span className="font-mono text-[12px] font-normal text-warning">{`${modified} modified`}</span>}
          {summary.status.length === 0 && <span className="font-mono text-[12px] font-normal text-text-muted">none</span>}
        </h3>
        {summary.status.length > 0 && (
          <ul>
            {summary.status.map(({ status, file }) => {
              const { letter, ink } = LETTER[status] ?? CHANGED;
              return (
                <li key={`${status}:${file}`} className="flex items-center gap-3 h-7 font-mono text-[12.5px]">
                  <span className={`w-3 shrink-0 ${ink}`} title={status}>{letter}</span>
                  <span className="min-w-0 truncate text-foreground" title={file}>{file}</span>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section aria-label="Recent commits" className="flex flex-col gap-1.5">
        <h3>
          <button type="button" aria-expanded={commitsShown} onClick={() => setCommitsShown(shown => !shown)} className="w-full h-8 flex items-center gap-2.5 text-left text-[14.5px] font-semibold text-foreground">
            Recent commits{' '}
            <span className="flex-1 font-mono text-[12px] font-normal text-text-muted">{summary.commits.length}</span>
            {commitsShown ? <ChevronDown aria-hidden className="w-4 h-4 text-text-muted" /> : <ChevronRight aria-hidden className="w-4 h-4 text-text-muted" />}
          </button>
        </h3>
        {commitsShown && (
          <ul>
            {summary.commits.map(commit => (
              <li key={commit.hash} className="flex items-center gap-3 h-7 text-[13px]" title={`${commit.subject} · ${commit.author}`}>
                <span className="shrink-0 font-mono text-[12px] text-text-muted">{commit.hash}</span>
                <span className="flex-1 min-w-0 truncate text-foreground">{commit.subject}</span>
                <span data-volatile className="shrink-0 font-mono text-[11.5px] text-text-muted">{commit.when}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
