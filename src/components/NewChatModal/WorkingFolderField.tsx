'use client';

import { useEffect, useState } from 'react';
import { Folder, FolderOpen, FolderPlus, TriangleAlert } from 'lucide-react';
import { Button, Input, SegmentedControl } from '@/components/ui';
import type { SegmentedOption } from '@/components/ui';
import { comparablePath, joinPath, tildePath, toSlashes } from '@/lib/display-path';
import { OptionRow, OPTION_CONTROL_WIDTH } from './OptionsRow';
import { folderNameOf } from './logic';

type WorksIn = 'project' | 'own';
const WORKS_IN: SegmentedOption<WorksIn>[] = [
  { value: 'project', label: 'the project folder' },
  { value: 'own', label: 'a separate copy' },
];

/** What Save will do with the name typed, said before it is pressed. */
type Preview =
  | { kind: 'reading' }
  | { kind: 'uses'; path: string; branch: string }
  | { kind: 'plain'; path: string }
  | { kind: 'creates'; path: string; name: string; from: string };

/**
 * Where an agent works (frames 2.13 to 2.17 of design/settings-1812/c2-ai-providers.pen): the project folder, or a
 * separate copy of the project of its own. The name is a folder under the project's .worktrees, and was a trap
 * (audit of 18 December, Q2 and Q4): a name matching no folder made a git working copy without a word, an old
 * folder that is not one was taken as it is, a space became a dash as it was typed. So nothing is filled in for
 * you, the example does not look like a value, a folder can be chosen instead of typed, and a line says what Save
 * will do, read from the disk, before it is pressed.
 */
export function WorkingFolderField({ projectPath, useWorktree, onToggleWorktree, locked, worktreePath, branchName, onBranchNameChange }: {
  projectPath: string;
  useWorktree: boolean;
  onToggleWorktree: () => void;
  /** An agent already in its own copy: shown, not changed here. */
  locked?: boolean;
  worktreePath?: string;
  branchName: string;
  onBranchNameChange: (name: string) => void;
}) {
  const name = folderNameOf(branchName);
  const root = projectPath ? joinPath(projectPath, '.worktrees') : '';
  const target = root && name ? joinPath(root, name) : '';
  const [preview, setPreview] = useState<Preview | null>(null);
  const [chooseError, setChooseError] = useState<string | null>(null);

  // Read what is at that path, a moment after the typing stops: a copy of the project (its branch), a plain folder
  // (no git in it), or nothing yet.
  useEffect(() => {
    if (!useWorktree || locked || !target) { setPreview(null); return; }
    let cancelled = false;
    setPreview({ kind: 'reading' });
    const timer = setTimeout(async () => {
      const shell = window.electronAPI?.shell;
      const here = await shell?.branch(target).catch(() => null);
      if (cancelled) return;
      if (here?.success && here.output?.trim()) { setPreview({ kind: 'uses', path: target, branch: here.output.trim() }); return; }
      const listing = await window.electronAPI?.system?.orphanFolders?.().catch(() => null);
      if (cancelled) return;
      const plain = listing?.folders.some(f => comparablePath(f.path) === comparablePath(target));
      if (plain) { setPreview({ kind: 'plain', path: target }); return; }
      const from = await shell?.branch(projectPath).catch(() => null);
      if (cancelled) return;
      setPreview({ kind: 'creates', path: target, name, from: from?.success && from.output?.trim() ? from.output.trim() : 'the project\'s branch' });
    }, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [useWorktree, locked, target, name, projectPath]);

  const choose = async () => {
    const picked = await window.electronAPI?.dialog?.openFolder?.();
    if (!picked) return;
    const inside = comparablePath(picked).startsWith(comparablePath(root) + '/');
    if (!inside) { setChooseError(`Choose a folder inside ${tildePath(root)}`); return; }
    setChooseError(null);
    onBranchNameChange(toSlashes(picked).slice(toSlashes(root).length + 1));
  };

  if (locked && worktreePath) {
    return (
      <OptionRow label="Works in" hint="its own separate copy">
        <span className="flex items-center gap-2 font-mono text-[11.5px] text-foreground truncate">
          <Folder className="w-3.5 h-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{tildePath(worktreePath)}{branchName ? ` · branch ${branchName}` : ''}</span>
        </span>
      </OptionRow>
    );
  }

  return (
    <>
      <OptionRow label="Works in">
        <SegmentedControl
          className="font-mono"
          ariaLabel="Works in"
          options={WORKS_IN}
          value={useWorktree ? 'own' : 'project'}
          onChange={v => { if ((v === 'own') !== useWorktree) onToggleWorktree(); }}
        />
      </OptionRow>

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
          </div>
          {chooseError && <p className="text-[11.5px] text-status-error">{chooseError}</p>}
          {name && name !== branchName.trim() && (
            <p className="font-mono text-[10.5px] text-muted-foreground">folder {name}</p>
          )}
          {preview && preview.kind !== 'reading' && <PreviewLine preview={preview} />}
        </div>
      )}
    </>
  );
}

function PreviewLine({ preview }: { preview: Exclude<Preview, { kind: 'reading' }> }) {
  const at = tildePath(preview.path);
  const [Icon, tone, text] =
    preview.kind === 'uses' ? [Folder, 'text-muted-foreground', `Uses the existing folder ${at} as it is, on its branch ${preview.branch}. Nothing is created.`]
      : preview.kind === 'plain' ? [TriangleAlert, 'text-status-waiting', `${at} is not a separate copy of the project: the agent works in it as it is, outside the project's history. Nothing is created.`]
        : [FolderPlus, 'text-muted-foreground', `Creates a new folder, ${at}: a separate copy of the project on a new branch ${preview.name}, made from ${preview.from}.`];
  return (
    <p data-working-folder-preview={preview.kind} className={`flex items-start gap-2 px-2.5 py-2 border border-border bg-secondary text-[12px] leading-snug ${tone}`}>
      <Icon className="w-3.5 h-3.5 mt-px shrink-0" aria-hidden />
      <span>{text}</span>
    </p>
  );
}
