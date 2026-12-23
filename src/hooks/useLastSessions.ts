'use client';

import { useEffect, useMemo, useState } from 'react';

/** How long main is given to go on reading before it is asked again. */
const AGAIN_MS = 2000;

/**
 * When a CLI last wrote a conversation in each of Tars's projects, whichever CLI it is, asked again while main is still
 * reading. A project with none, or that could not be read, is left out: the page then says what its agents and its chats
 * know. `read`: main has been through them all, and knows every folder a CLI worked in.
 */
export function useLastSessions(paths: readonly string[]): { seen: ReadonlyArray<{ path: string; lastActivity: string }>; read: boolean } {
  const [found, setFound] = useState<Record<string, string>>({});
  const [read, setRead] = useState(false);
  const asked = [...new Set(paths)].sort().join('\n');
  useEffect(() => {
    const sessions = window.electronAPI?.sessions;
    if (!sessions || !asked) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const { projects, reading } = await sessions.last();
        if (left) return;
        setFound(Object.fromEntries(projects.map(project => [project.projectPath, project.lastActiveAt])));
        if (reading) timer = setTimeout(() => void ask(), AGAIN_MS);
        else setRead(true);
      } catch (error) {
        console.error('projects: the last sessions were not read', error);
      }
    };
    void ask();
    return () => { left = true; clearTimeout(timer); };
  }, [asked]);
  const seen = useMemo(() => Object.entries(found).map(([path, lastActivity]) => ({ path, lastActivity })), [found]);
  return { seen, read };
}
