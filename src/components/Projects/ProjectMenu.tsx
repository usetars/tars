'use client';

import { useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, Copy, Ellipsis, Eye, EyeOff, FolderOpen, LogOut, Pin, PinOff, X } from 'lucide-react';
import { Button, DialogShell, Menu, MenuItem, MenuRule, useNameTip } from '@/components/ui';
import { projectNameOf, refreshChats } from '@/hooks/useChats';
import { removeProject, setDefaultProject, setProjectHidden, useProjectPrefs } from '@/hooks/useProjectPrefs';
import { rendererPlatform } from '@/lib/display-path';
import { ipcReason } from '@/lib/ipc-error';
import { pathOf } from '@/lib/project-counts';
import { chatsToSettle, removalLines, type ProjectLine } from '@/lib/projects-page';
import type { ChatView } from '@/types/electron';

const ICON = 'w-3.5 h-3.5 shrink-0';

export const projectHref = (path: string) => `/project?path=${encodeURIComponent(path)}`;

/** The button at the end of a window's title; `disabled` while what it asked for cannot be left. */
export function CloseButton({ onClose, disabled = false }: { onClose: () => void; disabled?: boolean }) {
  const { control, tip } = useNameTip<HTMLButtonElement, { onClick: () => void; 'aria-disabled'?: boolean }>({ onClick: () => { if (!disabled) onClose(); }, 'aria-disabled': disabled || undefined }, 'Close');
  return (
    <>
      <button type="button" {...control} className={`w-8 h-8 flex items-center justify-center border border-border-accent text-text-secondary transition-colors ${disabled ? 'opacity-40 cursor-not-allowed' : 'hover:text-foreground hover:bg-secondary'}`}>
        <X aria-hidden className="w-4 h-4" />
      </button>
      {tip}
    </>
  );
}

const Refusal = ({ children }: { children: string }) => <p role="alert" className="mt-4 text-[13.5px] text-danger [overflow-wrap:anywhere]">{children}</p>;

/** What `run` was refused, said in the window that asked it, which stays open. */
function useAsked(run: () => Promise<string | null>, onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const ask = async () => {
    setBusy(true);
    setRefused(null);
    let why: string | null;
    try {
      why = await run();
    } catch (error) {
      why = `${ipcReason(error, 'The call failed').replace(/[.\s]+$/, '')}.`;
    }
    setBusy(false);
    if (why) setRefused(why);
    else onDone();
  };
  return { busy, refused, ask };
}

/** What goes and what stays, before a project is taken off Tars (8.11). Why main refused is said in its own words. */
export function RemoveDialog({ line, chats, onClose, onRemoved }: { line: ProjectLine; chats: readonly ChatView[]; onClose: () => void; onRemoved?: () => void }) {
  const { busy, refused, ask } = useAsked(async () => {
    const why = await removeProject(line.path);
    await refreshChats();
    return why;
  }, () => { onClose(); onRemoved?.(); });
  const says = removalLines({ path: line.path, agents: line.team.length, chats: chatsToSettle(chats, line.path), missing: line.missing });
  return (
    <DialogShell
      width={640}
      title={`Remove ${line.name} from Tars?`}
      headerRight={<CloseButton onClose={onClose} />}
      onClose={onClose}
      footerRight={(
        <>
          <Button size="lg" onClick={onClose}>Cancel</Button>
          <Button size="lg" variant="danger" busy={busy} onClick={() => void ask()}><LogOut aria-hidden className="w-4 h-4" />Remove</Button>
        </>
      )}
    >
      <ul className="flex flex-col gap-2.5">
        {says.map((text, i) => (
          <li key={text} className="flex items-baseline gap-2.5 text-[14.5px] leading-[1.45] text-foreground">
            <span aria-hidden className={`w-[7px] h-[7px] shrink-0 -translate-y-px ${i === 0 && line.team.length > 0 ? 'bg-danger' : 'bg-status-idle'}`} />
            <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
          </li>
        ))}
      </ul>
      {refused && <Refusal>{refused}</Refusal>}
    </DialogShell>
  );
}

/** 8.10: another project is the default already. */
function DefaultDialog({ path, instead, onClose }: { path: string; instead: string; onClose: () => void }) {
  const { busy, refused, ask } = useAsked(async () => { await setDefaultProject(path); return null; }, onClose);
  return (
    <DialogShell
      width={600}
      title="Replace the default project?"
      headerRight={<CloseButton onClose={onClose} />}
      onClose={onClose}
      footerRight={(
        <>
          <Button size="lg" onClick={onClose}>Cancel</Button>
          <Button size="lg" variant="primary" busy={busy} onClick={() => void ask()}>Replace</Button>
        </>
      )}
    >
      <p className="text-[15px] leading-[1.45] text-text-secondary [overflow-wrap:anywhere]">{projectNameOf(instead)} is the default project. Replace it with {projectNameOf(path)}?</p>
      {refused && <Refusal>{refused}</Refusal>}
    </DialogShell>
  );
}

/**
 * What can be done with a project, from its row (8.05, 8.06) or from its page (8.09), and the two windows that ask first.
 * `onProblem` says why the last thing asked was not done, or null when it was.
 */
export function ProjectMenu({ line, chats, on, onProblem, onRemoved }: {
  line: ProjectLine;
  chats: readonly ChatView[];
  on: 'row' | 'page';
  onProblem: (problem: string | null) => void;
  onRemoved?: () => void;
}) {
  const router = useRouter();
  const { defaultPath } = useProjectPrefs();
  const anchor = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<'remove' | 'default' | null>(null);
  const label = `Actions for ${line.name}`;
  const { control, tip } = useNameTip<HTMLButtonElement, { onClick: () => void }>({ onClick: () => setOpen(was => !was) }, label);

  const does = (not: string, action: () => Promise<unknown> | undefined) => () => {
    setOpen(false);
    onProblem(null);
    Promise.resolve(action()).catch(error => onProblem(`${not}: ${ipcReason(error, 'the call failed').replace(/[.\s]+$/, '')}.`));
  };
  const reveal = async () => {
    const answer = await window.electronAPI?.shell?.reveal(line.path);
    if (!answer?.success) throw new Error(answer?.error ?? 'the app did not answer');
  };
  const pin = () => {
    if (line.isDefault) return setDefaultProject('');
    if (!defaultPath || pathOf(defaultPath) === line.path) return setDefaultProject(line.path);
    setAsking('default');
  };

  return (
    <div ref={anchor} className="shrink-0">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        {...control}
        className={`flex items-center justify-center transition-colors ${on === 'page' ? 'w-10 h-10 border border-border-accent' : 'w-8 h-8'} ${open ? 'bg-accent-dim text-accent-ink' : 'text-text-secondary hover:text-foreground hover:bg-secondary'}`}
      >
        <Ellipsis aria-hidden className="w-4 h-4" />
      </button>
      {!open && tip}
      {open && (
        <Menu anchor={anchor} align="right" width={280} label={label} onClose={() => setOpen(false)}>
          {on === 'row' && <MenuItem icon={<ArrowRight aria-hidden className={ICON} />} onClick={() => { setOpen(false); router.push(projectHref(line.path)); }}>Open</MenuItem>}
          <MenuItem icon={<FolderOpen aria-hidden className={ICON} />} onClick={does('Not shown', reveal)}>{rendererPlatform() === 'darwin' ? 'Reveal in Finder' : 'Show in the file manager'}</MenuItem>
          {on === 'page' && <MenuItem icon={<Copy aria-hidden className={ICON} />} onClick={does('Not copied', () => navigator.clipboard.writeText(line.path))}>Copy the path</MenuItem>}
          <MenuItem icon={line.isDefault ? <PinOff aria-hidden className={ICON} /> : <Pin aria-hidden className={ICON} />} onClick={does('Not changed', pin)}>{line.isDefault ? 'Unpin as default' : 'Pin as default'}</MenuItem>
          <MenuItem icon={line.hidden ? <Eye aria-hidden className={ICON} /> : <EyeOff aria-hidden className={ICON} />} onClick={does('Not changed', () => setProjectHidden(line.path, !line.hidden))}>{line.hidden ? 'Show in the sidebar' : 'Hide from the sidebar'}</MenuItem>
          <MenuRule />
          <MenuItem icon={<LogOut aria-hidden className={ICON} />} danger disabledReason={!line.added && !line.missing && 'Only a folder you added can be removed.'} onClick={() => { setOpen(false); setAsking('remove'); }}>Remove from Tars…</MenuItem>
        </Menu>
      )}
      {asking === 'remove' && <RemoveDialog line={line} chats={chats} onClose={() => setAsking(null)} onRemoved={onRemoved} />}
      {asking === 'default' && <DefaultDialog path={line.path} instead={defaultPath} onClose={() => setAsking(null)} />}
    </div>
  );
}
