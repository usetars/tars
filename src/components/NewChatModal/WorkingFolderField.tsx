'use client';

import { useEffect, useState } from 'react';
import { Folder, FolderOpen, FolderPlus, TriangleAlert } from 'lucide-react';
import { Button, Input, SegmentedControl } from '@/components/ui';
import type { SegmentedOption } from '@/components/ui';
import type { WorktreeFolder } from '@/types/electron';
import { joinPath, tildePath, toSlashes } from '@/lib/display-path';
import { OptionRow, OPTION_CONTROL_WIDTH } from './OptionsRow';
import { folderNameOf } from './logic';

type WorksIn = 'project' | 'own';
const WORKS_IN: SegmentedOption<WorksIn>[] = [
  { value: 'project', label: 'the project folder' },
  { value: 'own', label: 'a separate copy' },
];

/** What Save will do with the name, as main reads it (agent.worktreeFolders, agent.checkWorktree), before Save. */
export type FolderPreview =
  | { kind: 'reading' }
  | { kind: 'uses'; path: string; branch: string }
  | { kind: 'creates'; path: string; name: string }
  | { kind: 'refused'; text: string };

/** An agent already in its own copy: kept, moved to another (Change), or taken back to the project folder. */
export type WorktreeMode = 'keep' | 'change' | 'remove';

/** Whether Save may go, and whether it must ask main to make the copy (`create`). */
export interface FolderVerdict { ready: boolean; refused: boolean; creates: boolean }

const KIND_WORD: Record<WorktreeFolder['kind'], string> = {
  worktree: 'copy', clone: 'clone', folder: 'not a copy', link: 'link',
};

/**
 * Where an agent works (frames 2.13 to 2.17 of design/settings-1812/c2-ai-providers.pen): the project folder, or a
 * separate copy of its own under the project's .worktrees. Nothing is filled in, the example is no value, a folder
 * can be picked from those main lists, and a line read from main says what Save will do before it can be pressed:
 * take a copy as it is, make a new one (sent with create), or refuse a plain folder, a link or a copy another agent
 * works in (audit of #961, B1 and I3).
 */
export function WorkingFolderField({ projectPath, agentId, useWorktree, onToggleWorktree, locked: hasOwn, worktreePath, branchName, onBranchNameChange, onVerdict, mode = 'keep', onModeChange }: {
  projectPath: string;
  /** The agent being edited, whose check main answers for (agent.checkWorktree); none in New agent. */
  agentId?: string;
  useWorktree: boolean;
  onToggleWorktree: () => void;
  /** An agent already in its own copy: shown, not changed here. */
  locked?: boolean;
  worktreePath?: string;
  branchName: string;
  onBranchNameChange: (name: string) => void;
  onVerdict: (v: FolderVerdict) => void;
  mode?: WorktreeMode;
  onModeChange?: (m: WorktreeMode) => void;
}) {
  // Its own copy is changed here only after Change: until then it is shown, with the way out.
  const locked = !!hasOwn && mode !== 'change';
  const name = folderNameOf(branchName);
  const root = projectPath ? joinPath(projectPath, '.worktrees') : '';
  const [folders, setFolders] = useState<WorktreeFolder[] | null>(null);
  const [preview, setPreview] = useState<FolderPreview | null>(null);
  const [chooseError, setChooseError] = useState<string | null>(null);

  // The folders main finds under .worktrees, each with its kind, branch and agents.
  useEffect(() => {
    if (!useWorktree || locked || !projectPath) { setFolders(null); return; }
    let cancelled = false;
    void window.electronAPI?.agent?.worktreeFolders?.(projectPath)
      .then(list => { if (!cancelled) setFolders(list ?? []); })
      .catch(() => { if (!cancelled) setFolders([]); });
    return () => { cancelled = true; };
  }, [useWorktree, locked, projectPath]);

  // What Save would do with this name, read from main a moment after the typing stops.
  useEffect(() => {
    if (!useWorktree || locked || !name || folders === null) { setPreview(null); return; }
    let cancelled = false;
    setPreview({ kind: 'reading' });
    const timer = setTimeout(async () => {
      const found = folders.find(f => f.name === name);
      let next: FolderPreview;
      if (agentId) {
        const r = await window.electronAPI?.agent?.checkWorktree?.(agentId, name).catch(() => null);
        if (!r) next = { kind: 'refused', text: 'could not be read' };
        else if ('error' in r) next = { kind: 'refused', text: r.error };
        else if (r.outcome === 'existing') next = { kind: 'uses', path: r.worktreePath, branch: r.branchName };
        else next = { kind: 'creates', path: r.worktreePath, name: r.branchName };
      } else if (!found) next = { kind: 'creates', path: joinPath(root, name), name };
      else if (found.kind === 'folder') next = { kind: 'refused', text: `${tildePath(found.worktreePath)} is not a copy of the project` };
      else if (found.kind === 'link') next = { kind: 'refused', text: `${tildePath(found.worktreePath)} is a link out of the project` };
      else if (found.usedBy.length) next = { kind: 'refused', text: `${tildePath(found.worktreePath)} is another agent's` };
      else next = { kind: 'uses', path: found.worktreePath, branch: found.branch ?? 'its branch' };
      if (!cancelled) setPreview(next);
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [useWorktree, locked, name, folders, agentId, root]);

  const ready = !useWorktree || !!locked || (!!preview && preview.kind !== 'reading');
  const refused = !!useWorktree && !locked && preview?.kind === 'refused';
  const creates = !!useWorktree && !locked && preview?.kind === 'creates';
  useEffect(() => { onVerdict({ ready, refused, creates }); }, [ready, refused, creates, onVerdict]);

  const choose = async () => {
    const picked = await window.electronAPI?.dialog?.openFolder?.();
    if (!picked) return;
    const base = toSlashes(root) + '/';
    if (!toSlashes(picked).startsWith(base)) { setChooseError(`Choose a folder inside ${tildePath(root)}`); return; }
    setChooseError(null);
    onBranchNameChange(toSlashes(picked).slice(base.length));
  };

  if (hasOwn && worktreePath && mode !== 'change') {
    return (
      <div data-own-copy={mode} className="px-4 py-3 space-y-2">
        <div className="flex items-center gap-2">
          <span className="text-[12.5px] text-foreground">Works in</span>
          <span className="ml-2 flex items-center gap-2 min-w-0 font-mono text-[11.5px] text-foreground">
            <Folder className="w-3.5 h-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{tildePath(worktreePath)}{branchName ? ` · branch ${branchName}` : ''}</span>
          </span>
          <span className="flex-1" />
          {mode === 'keep' ? (
            <>
              <Button variant="secondary" size="md" onClick={() => { onBranchNameChange(''); onModeChange?.('change'); }}>Change</Button>
              <Button variant="secondary" size="md" onClick={() => onModeChange?.('remove')}>Back to the project folder</Button>
            </>
          ) : (
            <Button variant="secondary" size="md" onClick={() => onModeChange?.('keep')}>Keep it</Button>
          )}
        </div>
        {mode === 'remove' && (
          <p data-working-folder-preview="removes" className="flex items-start gap-2 px-2.5 py-2 border border-border bg-secondary text-[12px] leading-snug text-muted-foreground">
            <Folder className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden />
            <span>{`Works in the project folder. ${tildePath(worktreePath)} stays on disk.`}</span>
          </p>
        )}
      </div>
    );
  }

  return (
    <>
      {!hasOwn && (
        <OptionRow label="Works in">
          <SegmentedControl
            className="font-mono"
            ariaLabel="Works in"
            options={WORKS_IN}
            value={useWorktree ? 'own' : 'project'}
            onChange={v => { if ((v === 'own') !== useWorktree) onToggleWorktree(); }}
          />
        </OptionRow>
      )}

      {useWorktree && (
        <div data-working-folder className="px-4 py-3 space-y-2">
          <div className="flex items-center gap-3">
            <span className="flex-1 text-[12.5px] text-foreground">Name of the separate copy</span>
            <Input
              aria-label="Name of the separate copy"
              className={OPTION_CONTROL_WIDTH}
              value={branchName}
              onChange={e => { setChooseError(null); onBranchNameChange(e.target.value); }}
              placeholder="for example fix-login"
            />
            <Button variant="secondary" size="md" onClick={choose}>
              <FolderOpen className="w-3.5 h-3.5" aria-hidden />
              Choose a folder
            </Button>
            {hasOwn && <Button variant="secondary" size="md" onClick={() => onModeChange?.('keep')}>Keep it</Button>}
          </div>
          {chooseError && <p className="text-[11.5px] text-status-error">{chooseError}</p>}
          {name && name !== branchName.trim() && <p className="font-mono text-[10.5px] text-muted-foreground">folder {name}</p>}
          {!!folders?.length && (
            <div data-worktree-folders className="border border-border divide-y divide-border">
              {folders.map(f => (
                <button
                  key={f.name}
                  type="button"
                  onClick={() => { setChooseError(null); onBranchNameChange(f.name); }}
                  className={`w-full h-8 px-2.5 flex items-center gap-3 text-left font-mono text-[11px] ${f.name === name ? 'bg-accent-dim text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
                >
                  <span className="truncate text-foreground">{f.name}</span>
                  <span className="ml-auto shrink-0">{KIND_WORD[f.kind]}</span>
                  <span className="w-[120px] shrink-0 text-right truncate">{f.branch ?? ''}</span>
                  <span className="w-[70px] shrink-0 text-right">{f.usedBy.length ? `${f.usedBy.length} agent${f.usedBy.length === 1 ? '' : 's'}` : 'free'}</span>
                </button>
              ))}
            </div>
          )}
          {preview && preview.kind !== 'reading' && <PreviewLine preview={preview} />}
        </div>
      )}
    </>
  );
}

function PreviewLine({ preview }: { preview: Exclude<FolderPreview, { kind: 'reading' }> }) {
  const [Icon, tone, text] =
    preview.kind === 'uses' ? [Folder, 'text-muted-foreground', `Uses ${tildePath(preview.path)} as it is, on branch ${preview.branch}.`]
      : preview.kind === 'refused' ? [TriangleAlert, 'text-status-error', `Refused: ${preview.text}.`]
        : [FolderPlus, 'text-muted-foreground', `Creates ${tildePath(preview.path)}, a new copy on branch ${preview.name}.`];
  return (
    <p data-working-folder-preview={preview.kind} className={`flex items-start gap-2 px-2.5 py-2 border border-border bg-secondary text-[12px] leading-snug ${tone}`}>
      <Icon className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden />
      <span>{text}</span>
    </p>
  );
}
