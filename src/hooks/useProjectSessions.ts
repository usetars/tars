'use client';

import { useEffect, useState } from 'react';
import { ipcReason } from '@/lib/ipc-error';
import type { ProjectSession, SessionList, SessionMessage } from '@/types/electron';

/** The most `sessions.list` gives. */
const MOST = 200;
/** How long main is given to count the messages before it is asked for them again. */
const COUNTING_MS = 2000;

/** The conversations the CLIs keep of a project, newest first; null until they are read. */
export function useProjectSessions(projectPath: string | null): { list: SessionList | null; problem: string | null } {
  const [read, setRead] = useState<{ of: string; list: SessionList | null; problem: string | null } | null>(null);
  useEffect(() => {
    if (!projectPath) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const list = await window.electronAPI?.sessions?.list({ projectPath, limit: MOST });
        if (left || !list) return;
        setRead({ of: projectPath, list, problem: null });
        if (list.counting) timer = setTimeout(() => void ask(), COUNTING_MS);
      } catch (error) {
        if (!left) setRead({ of: projectPath, list: null, problem: ipcReason(error, 'no reason was given') });
      }
    };
    void ask();
    return () => { left = true; clearTimeout(timer); };
  }, [projectPath]);
  return read && read.of === projectPath ? read : { list: null, problem: null };
}

export type SessionRead = { of: string; messages: SessionMessage[]; total: number; session?: ProjectSession } | { of: string; error: string };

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
