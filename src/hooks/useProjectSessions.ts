'use client';

import { useEffect, useState } from 'react';
import { ipcReason } from '@/lib/ipc-error';
import { SESSIONS } from '@/lib/projects-page';
import type { AgentProvider, ProjectSession, SessionList, SessionMessage } from '@/types/electron';

/** The most `sessions.list` gives. */
const MOST = 200;
/** How long main is given to read or to count before it is asked again. */
const AGAIN_MS = 2000;

export interface PastSessions {
  /** What is known so far; null until main answers. */
  list: SessionList | null;
  problem: string | null;
  /** The CLI whose sessions alone are listed; null for all of them. */
  cli: string | null;
  setCli: (cli: string | null) => void;
  /** Every session is shown, and not the first few. */
  all: boolean;
  showAll: () => void;
}

/** The conversations the CLIs keep of a project, newest first; asked again while main is still reading them. */
export function useProjectSessions(projectPath: string | null): PastSessions {
  const [read, setRead] = useState<{ of: string; list: SessionList | null; problem: string | null } | null>(null);
  const [view, setView] = useState<{ of: string | null; cli: string | null; all: boolean }>({ of: null, cli: null, all: false });
  const { cli, all } = view.of === projectPath ? view : { cli: null, all: false };
  useEffect(() => {
    if (!projectPath) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        // A count reads a whole session: only the ones in view are counted.
        const list = await window.electronAPI?.sessions?.list({ projectPath, limit: MOST, count: all ? MOST : SESSIONS, ...(cli ? { provider: cli as AgentProvider } : {}) });
        if (left || !list) return;
        setRead({ of: projectPath, list, problem: null });
        if (list.counting || list.reading) timer = setTimeout(() => void ask(), AGAIN_MS);
      } catch (error) {
        if (!left) setRead({ of: projectPath, list: null, problem: ipcReason(error, 'no reason was given') });
      }
    };
    void ask();
    return () => { left = true; clearTimeout(timer); };
  }, [projectPath, cli, all]);
  const known = read && read.of === projectPath ? read : { list: null, problem: null };
  return {
    list: known.list, problem: known.problem, cli, all,
    setCli: next => setView({ of: projectPath, cli: next, all: false }),
    showAll: () => setView({ of: projectPath, cli, all: true }),
  };
}

export type SessionRead = { of: string; messages: SessionMessage[]; total: number; session: ProjectSession } | { of: string; error: string };

/** The first messages of a session; null while they are read, or when none is asked for. */
export function useSessionMessages(key: string | null): SessionRead | null {
  const [read, setRead] = useState<SessionRead | null>(null);
  useEffect(() => {
    if (!key) return;
    let left = false;
    void (async () => {
      let next: SessionRead;
      try {
        const answer = await window.electronAPI?.sessions?.read({ key });
        next = answer?.success ? { ...answer, of: key } : { of: key, error: answer?.error ?? 'This window cannot read a session.' };
      } catch (error) {
        next = { of: key, error: `${ipcReason(error, 'The call failed').replace(/[.\s]+$/, '')}.` };
      }
      if (!left) setRead(next);
    })();
    return () => { left = true; };
  }, [key]);
  return read && read.of === key ? read : null;
}
