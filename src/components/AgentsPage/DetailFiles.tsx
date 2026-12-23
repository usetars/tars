'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, Copy, FileText, Folder, FolderOpen, Link2, Plus, Search, X } from 'lucide-react';
import type { FileNode } from '@/components/AgentWorld/constants';
import { Button, Input, LoadingPanel, Menu, MenuItem, MenuRule, SegmentedControl } from '@/components/ui';
import { projectNameOf } from '@/hooks/useChats';
import { instructionsFile, runsClaude } from '@/lib/agents-page';
import { joinPath, lastPathPart, toSlashes } from '@/lib/display-path';
import { buildFileTree } from '@/lib/file-tree';
import { ipcReason } from '@/lib/ipc-error';
import { pathOf, stateOf } from '@/lib/project-counts';
import type { AgentStatus } from '@/types/electron';

/** The lines of a file the detail shows: the rest is one copy of its path away. */
const LINES = 500;
/** How long the field rests before it searches. */
const TYPED_MS = 250;

interface Found { path: string; line?: number; text?: string }

/** Copy, and for two seconds that it was. */
function CopyButton({ text, label, children }: { text: string; label: string; children: (copied: boolean) => ReactNode }) {
  const [copied, setCopied] = useState(false);
  const late = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(late.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      return;
    }
    setCopied(true);
    clearTimeout(late.current);
    late.current = setTimeout(() => setCopied(false), 2000);
  };
  return (
    <button type="button" aria-label={copied ? 'Copied' : label} title={label} onClick={() => void copy()} className="h-8 px-2 shrink-0 flex items-center gap-1.5 text-[13px] text-text-secondary hover:text-foreground hover:bg-secondary transition-colors">
      {children(copied)}
    </button>
  );
}

function Tree({ nodes, depth, open, unfolded, changed, onOpen, onFold }: {
  nodes: readonly FileNode[];
  depth: number;
  open: string | null;
  unfolded: ReadonlySet<string>;
  changed: ReadonlySet<string>;
  onOpen: (path: string) => void;
  onFold: (path: string) => void;
}) {
  return (
    <ul>
      {nodes.map(node => {
        const folder = node.type === 'directory';
        const shown = folder && unfolded.has(node.path);
        const isOpen = open === node.path;
        const isChanged = !folder && changed.has(toSlashes(node.path));
        const Icon = folder ? (shown ? FolderOpen : Folder) : FileText;
        return (
          <li key={node.path}>
            <button
              type="button"
              aria-expanded={folder ? shown : undefined}
              aria-current={isOpen || undefined}
              onClick={() => (folder ? onFold(node.path) : onOpen(node.path))}
              title={node.name}
              style={{ paddingLeft: depth * 18 + 8 }}
              className={`w-full h-7 pr-2 flex items-center gap-2 text-left text-[13px] transition-colors focus-visible:-outline-offset-2 ${
                isOpen ? 'bg-accent-dim text-accent-ink' : isChanged ? 'text-status-waiting hover:bg-secondary' : 'text-foreground hover:bg-secondary'}`}
            >
              <Icon aria-hidden className={`w-3.5 h-3.5 shrink-0 ${isOpen || isChanged ? '' : 'text-text-muted'}`} />
              <span className="min-w-0 truncate">{node.name}</span>{' '}
              {isChanged && <span className="shrink-0 font-mono text-[11px]">changed</span>}
            </button>
            {shown && node.children && <Tree nodes={node.children} depth={depth + 1} {...{ open, unfolded, changed, onOpen, onFold }} />}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Memory in an agent's detail: the files it works on, the one its CLI reads its instructions in opened first, and the
 * other project it also reads.
 */
export function DetailFiles({ agent, folder, projects, onBrowse, onChanged }: {
  agent: AgentStatus;
  folder: string;
  projects: readonly string[];
  onBrowse?: () => Promise<string | null>;
  /** Its record changed: the page reads it again. */
  onChanged: () => void;
}) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [changed, setChanged] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [opened, setOpened] = useState<{ path: string; content: string | null; error?: string } | null>(null);
  const [mode, setMode] = useState<'names' | 'contents'>('names');
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  const fileAsked = useRef<string | null>(null);

  const openFile = useCallback(async (path: string) => {
    fileAsked.current = path;
    setOpened({ path, content: null });
    let answer: { content: string; error?: string } | undefined;
    try {
      answer = await window.electronAPI?.fs?.readTextFile(path);
    } catch (error) {
      answer = { content: '', error: ipcReason(error, 'the call failed') };
    }
    if (fileAsked.current !== path) return;
    setOpened({ path, content: answer?.content ?? '', error: answer ? answer.error : 'the app did not answer' });
  }, []);

  const { provider } = agent;
  useEffect(() => {
    let left = false;
    void (async () => {
      try {
        const listed = await window.electronAPI?.project?.listFiles(folder, 3);
        if (left) return;
        if (!listed?.success || !listed.files) {
          setProblem(listed?.error || 'the app did not answer');
          return;
        }
        const names = listed.files.map(toSlashes);
        setFiles(names);
        const first = instructionsFile(names, provider);
        if (first) void openFile(joinPath(folder, first));
        const diff = await window.electronAPI?.review?.diff(folder, undefined, { listOnly: true });
        if (!left && diff?.success && diff.diff) setChanged(new Set(diff.diff.files.map(file => toSlashes(joinPath(folder, file.path)))));
      } catch (error) {
        if (!left) setProblem(ipcReason(error, 'the call failed'));
      }
    })();
    return () => { left = true; };
  }, [folder, provider, openFile]);

  useEffect(() => {
    const words = query.trim();
    if (!words) {
      setFound(null);
      return;
    }
    let left = false;
    const typed = setTimeout(async () => {
      try {
        const api = window.electronAPI?.project;
        const rows: Found[] = mode === 'names'
          ? ((await api?.searchFiles(folder, words))?.files ?? []).map(path => ({ path }))
          : (await api?.searchContent(folder, words))?.hits ?? [];
        if (!left) setFound(rows);
      } catch {
        if (!left) setFound([]);
      }
    }, TYPED_MS);
    return () => { left = true; clearTimeout(typed); };
  }, [query, mode, folder]);

  const tree = useMemo(() => buildFileTree((files ?? []).map(file => `./${file}`), folder), [files, folder]);
  const fold = useCallback((path: string) => setUnfolded(was => {
    const next = new Set(was);
    if (!next.delete(path)) next.add(path);
    return next;
  }), []);

  const lines = opened?.content?.split('\n') ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-3">
        <div className="relative flex-1 min-w-0">
          <Search aria-hidden className="absolute left-0.5 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
          <Input type="search" aria-label="Search files" placeholder="Search files" value={query} onChange={event => setQuery(event.target.value)} className="pl-7" />
        </div>
        <SegmentedControl ariaLabel="Search in" value={mode} onChange={setMode} options={[{ value: 'names', label: 'names' }, { value: 'contents', label: 'contents' }]} />
      </div>

      {problem && <p role="alert" className="text-[13.5px] text-text-secondary [overflow-wrap:anywhere]">Not read: {problem.replace(/[.\s]+$/, '')}.</p>}
      {!files && !problem && <LoadingPanel what="Reading its files" />}
      {files && (
        <div className="flex items-start gap-4">
          <div className="w-[230px] max-[1499px]:w-[200px] shrink-0 max-h-[calc(100vh-430px)] min-h-[200px] overflow-y-auto">
            {found
              ? (
                <ul>
                  {found.length === 0 && <li className="px-2 text-[13px] leading-7 text-text-muted">Nothing found</li>}
                  {found.map(({ path, line, text }, i) => (
                    <li key={`${path}:${line ?? i}`}>
                      <button type="button" data-file-found onClick={() => void openFile(joinPath(folder, path))} title={path} className="w-full px-2 py-1 flex flex-col text-left hover:bg-secondary transition-colors focus-visible:-outline-offset-2">
                        <span className="w-full truncate text-[13px] text-foreground">{lastPathPart(path)}{line !== undefined && <span className="font-mono text-[11px] text-text-muted">{` :${line}`}</span>}</span>
                        {text && <span className="w-full truncate font-mono text-[11px] text-text-muted">{text.trim()}</span>}
                      </button>
                    </li>
                  ))}
                </ul>
              )
              : <Tree nodes={tree} depth={0} open={opened?.path ?? null} unfolded={unfolded} changed={changed} onOpen={path => void openFile(path)} onFold={fold} />}
          </div>
          {opened && (
            <div data-file-open className="flex-1 min-w-0 flex flex-col gap-2">
              <div className="flex items-center gap-1 h-8">
                <span className="flex-1 min-w-0 truncate font-mono text-[12.5px] text-foreground" title={opened.path}>{lastPathPart(opened.path)}</span>
                <CopyButton text={opened.content ?? ''} label="Copy">
                  {copied => <>{copied ? <Check aria-hidden className="w-3.5 h-3.5 text-success" /> : <Copy aria-hidden className="w-3.5 h-3.5" />}<span className="w-[46px]">{copied ? 'Copied' : 'Copy'}</span></>}
                </CopyButton>
                <CopyButton text={opened.path} label="Copy its path">
                  {copied => (copied ? <Check aria-hidden className="w-3.5 h-3.5 text-success" /> : <Link2 aria-hidden className="w-3.5 h-3.5" />)}
                </CopyButton>
              </div>
              {opened.error && <p role="alert" className="text-[13px] text-text-secondary [overflow-wrap:anywhere]">Not read: {opened.error.replace(/[.\s]+$/, '')}.</p>}
              {opened.content !== null && !opened.error && (
                <div tabIndex={0} role="group" aria-label={lastPathPart(opened.path)} className="max-h-[calc(100vh-470px)] min-h-[160px] overflow-y-auto bg-background py-2.5 pr-3">
                  {lines.slice(0, LINES).map((line, i) => (
                    <p key={i} className="flex gap-3 font-mono text-[12.5px] leading-[21px]">
                      <span aria-hidden className="w-9 shrink-0 text-right text-text-muted select-none">{i + 1}</span>
                      <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere] text-foreground">{line}</span>
                    </p>
                  ))}
                  {lines.length > LINES && <p className="pt-2 pl-12 font-mono text-[11.5px] text-text-muted">{`${lines.length - LINES} more lines`}</p>}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <AlsoReads agent={agent} projects={projects} onBrowse={onBrowse} onChanged={onChanged} />
    </div>
  );
}

function AlsoReads({ agent, projects, onBrowse, onChanged }: Omit<Parameters<typeof DetailFiles>[0], 'folder'>) {
  const [choosing, setChoosing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const adder = useRef<HTMLDivElement>(null);
  const also = agent.secondaryProjectPath;
  const own = [agent.projectPath, agent.worktreePath, also].filter(Boolean).map(path => pathOf(path as string));
  const others = projects.filter(path => !own.includes(pathOf(path)));

  const save = async (path: string | null) => {
    setChoosing(false);
    setProblem(null);
    try {
      const answer = await window.electronAPI?.agent?.setSecondaryProject({ id: agent.id, secondaryProjectPath: path });
      if (!answer?.success) {
        setProblem(answer?.error || 'the app did not answer');
        return;
      }
      onChanged();
      // Its session reads it at once; one that sleeps or is stopped starts with it, and a key typed there would wake it.
      const state = stateOf(agent);
      if (path && runsClaude(agent.provider) && (state === 'rest' || state === 'working')) await window.electronAPI?.agent?.sendInput({ id: agent.id, input: `/add-dir ${path}\r` });
    } catch (error) {
      setProblem(ipcReason(error, 'the call failed'));
    }
  };
  const browse = async () => {
    setChoosing(false);
    const path = await onBrowse?.();
    if (path) await save(path);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2.5 min-h-8">
        <h3 className="shrink-0 text-[13.5px] font-semibold text-foreground">Also reads</h3>
        {also && (
          <span className="min-w-0 h-8 pl-2.5 flex items-center border border-status-waiting text-status-waiting" title={also}>
            <span className="min-w-0 truncate font-mono text-[12px]">{projectNameOf(also)}</span>
            <button type="button" aria-label={`Stop reading ${projectNameOf(also)}`} onClick={() => void save(null)} className="w-8 h-full shrink-0 flex items-center justify-center hover:bg-secondary transition-colors focus-visible:-outline-offset-2">
              <X aria-hidden className="w-3 h-3" />
            </button>
          </span>
        )}
        <span className="flex-1" />
        <div ref={adder} className="shrink-0">
          <Button size="sm" aria-haspopup="menu" aria-expanded={choosing} onClick={() => setChoosing(on => !on)}><Plus aria-hidden className="w-3.5 h-3.5" />Add a project</Button>
        </div>
        {choosing && (
          <Menu anchor={adder} align="right" width={230} label="Also reads" onClose={() => setChoosing(false)}>
            {others.map(path => <MenuItem key={path} title={path} icon={<Folder aria-hidden className="w-3.5 h-3.5 shrink-0" />} onClick={() => void save(path)}>{projectNameOf(path)}</MenuItem>)}
            {others.length > 0 && onBrowse && <MenuRule />}
            {onBrowse && <MenuItem icon={<FolderOpen aria-hidden className="w-3.5 h-3.5 shrink-0" />} onClick={() => void browse()}>Choose a folder</MenuItem>}
          </Menu>
        )}
      </div>
      {problem && <p role="alert" className="text-[13px] text-text-secondary [overflow-wrap:anywhere]">Not saved: {problem.replace(/[.\s]+$/, '')}.</p>}
    </div>
  );
}
