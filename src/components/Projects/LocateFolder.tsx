'use client';

import { useState } from 'react';
import { FolderCheck, FolderSearch, FolderX, X } from 'lucide-react';
import { Button, DialogShell, useNameTip } from '@/components/ui';
import { refreshChats } from '@/hooks/useChats';
import { readMissing } from '@/hooks/useMissingProjects';
import { followed, mayStartOver, willFollow } from '@/lib/conversations-follow';
import { tildePath } from '@/lib/display-path';
import { ipcReason } from '@/lib/ipc-error';
import { pathOf } from '@/lib/project-counts';
import { projectMoved } from '@/lib/project-moved';
import { missingWords, notMovedWords, type ProjectLine } from '@/lib/projects-page';
import { CloseButton } from './ProjectMenu';

/** A project whose folder was moved, found again: the folder picked, the question, and what came of it. */
export function useLocate(line: ProjectLine | null, onMoved: (to: string) => void) {
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ path: string; why: string } | null>(null);
  const [moved, setMoved] = useState<{ name: string; to: string; says: string } | null>(null);

  const pick = async () => {
    setRefused(null);
    try {
      const folder = await window.electronAPI?.dialog?.openFolder();
      if (folder) setPicked(pathOf(folder));
    } catch (error) {
      if (line) setRefused({ path: line.path, why: notMovedWords(ipcReason(error, 'the folders could not be shown')) });
    }
  };
  const use = async () => {
    if (!line || !picked) return;
    setBusy(true);
    let why: string | null = null;
    let there = false;
    let to = picked;
    try {
      const answer = await window.electronAPI?.projects?.locate({ path: line.path, to: picked });
      if (answer?.success) to = answer.path;
      else { why = answer?.error ?? 'the app did not answer'; there = answer?.code === 'there'; }
    } catch (error) {
      why = ipcReason(error, 'the call failed');
    }
    setBusy(false);
    setPicked(null);
    // There after all: once the disk is asked again, the page no longer says it is missing.
    if (there && !(await readMissing()).some(one => pathOf(one.path) === line.path)) return;
    if (why) { setRefused({ path: line.path, why: notMovedWords(why) }); return; }
    projectMoved(line.path, to);
    setMoved({ name: line.name, to, says: followed({ agents: line.team.length, programs: line.programs }) });
    onMoved(to);
    void refreshChats();
  };
  return {
    picked, busy, pick, use,
    cancel: () => { if (!busy) setPicked(null); },
    refused: refused && refused.path === line?.path ? refused.why : null,
    moved: moved && moved.to === line?.path ? moved : null,
    dismiss: () => setMoved(null),
  };
}
type Locate = ReturnType<typeof useLocate>;

/** 8.14, and 8.36 when it was not moved. Behind the question, the one orange button is the question's; `quiet`, there is none (8.50). */
export function MissingFolder({ line, locate, now, onRemove, quiet = false }: { line: ProjectLine; locate: Locate; now: Date; onRemove: () => void; quiet?: boolean }) {
  const since = missingWords(line.missingSince, now);
  return (
    <div data-project-missing role="alert" className="py-3 flex items-center gap-3 border-y border-danger">
      <FolderX aria-hidden className="w-[18px] h-[18px] shrink-0 text-danger" />
      <div className="flex-1 min-w-0 flex flex-col gap-1">
        <p className="flex items-baseline flex-wrap gap-x-3">
          <span className="min-w-0 text-[15px] font-semibold text-foreground [overflow-wrap:anywhere]">{tildePath(line.path)} is missing</span>{' '}
          {since && <span data-volatile className="shrink-0 font-mono text-[12px] text-text-muted">{since}</span>}
        </p>
        {locate.refused && <p className="text-[13.5px] leading-[1.45] text-danger [overflow-wrap:anywhere]">{locate.refused}</p>}
      </div>
      <Button onClick={onRemove}>Remove the project</Button>
      <Button variant={locate.picked || quiet ? 'secondary' : 'primary'} onClick={() => void locate.pick()}><FolderSearch aria-hidden className="w-3.5 h-3.5" />Locate the folder</Button>
    </div>
  );
}

/** 8.35, 8.42 and 8.43: what will follow, before anything does. Yellow marks what may be lost. */
export function LocateDialog({ line, locate }: { line: ProjectLine; locate: Locate }) {
  if (!locate.picked) return null;
  const project = { agents: line.team.length, programs: line.programs };
  const over = mayStartOver(project);
  return (
    <DialogShell
      width={640}
      title={`Use this folder for ${line.name}?`}
      headerRight={<CloseButton onClose={locate.cancel} disabled={locate.busy} />}
      onClose={locate.cancel}
      footerRight={(
        <>
          <Button size="lg" disabled={locate.busy} onClick={locate.cancel}>Cancel</Button>
          <Button size="lg" variant="primary" busy={locate.busy} busyLabel="Moving" onClick={() => void locate.use()}><FolderCheck aria-hidden className="w-4 h-4" />Use this folder</Button>
        </>
      )}
    >
      <ul className="flex flex-col gap-2.5">
        {[tildePath(locate.picked), ...willFollow(project), 'Nothing is deleted.'].map((text, i) => (
          <li key={text} className="flex items-baseline gap-2.5 leading-[1.45]">
            <span aria-hidden className={`w-[7px] h-[7px] shrink-0 -translate-y-px ${text === over ? 'bg-status-waiting' : 'bg-text-muted'}`} />
            <span className={`min-w-0 [overflow-wrap:anywhere] ${i === 0 ? 'font-mono text-[13.5px] text-foreground' : 'text-[14.5px] text-text-secondary'}`}>{text}</span>
          </li>
        ))}
      </ul>
    </DialogShell>
  );
}

/** 8.37 */
export function FolderMoved({ locate }: { locate: Locate }) {
  const { control, tip } = useNameTip<HTMLButtonElement, { onClick: () => void }>({ onClick: locate.dismiss }, 'Close');
  if (!locate.moved) return null;
  return (
    <div data-project-moved role="status" className="py-3 flex items-center gap-3 border-y border-border">
      <FolderCheck aria-hidden className="w-[18px] h-[18px] shrink-0 text-text-secondary" />
      <p className="flex-1 min-w-0 text-[15px] text-foreground [overflow-wrap:anywhere]">{locate.moved.name} is now in {tildePath(locate.moved.to)}. {locate.moved.says}</p>
      <button type="button" {...control} className="w-10 h-10 shrink-0 flex items-center justify-center border border-border-accent text-text-secondary hover:text-foreground hover:bg-secondary transition-colors"><X aria-hidden className="w-4 h-4" /></button>
      {tip}
    </div>
  );
}
