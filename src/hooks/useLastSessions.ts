'use client';

import { useEffect, useMemo, useState } from 'react';

/**
 * When a CLI last wrote a conversation in each of these projects, whichever CLI it is: `sessions.list` reads them all
 * alike. One project after the other, one session each, so nothing long is counted. A folder with none, or that could
 * not be read, is left out: the page then says what its agents and its chats know.
 */
export function useLastSessions(paths: readonly string[]): ReadonlyArray<{ path: string; lastActivity: string }> {
  const [read, setRead] = useState<Record<string, string>>({});
  const asked = [...new Set(paths)].sort().join('\n');
  useEffect(() => {
    const sessions = window.electronAPI?.sessions;
    if (!sessions || !asked) return;
    let left = false;
    void (async () => {
      const found: Record<string, string> = {};
      for (const path of asked.split('\n')) {
        try {
          const { sessions: [last] } = await sessions.list({ projectPath: path, limit: 1 });
          if (last) found[path] = last.lastActiveAt;
        } catch (error) {
          console.error('projects: the last session was not read', path, error);
        }
        if (left) return;
      }
      setRead(found);
    })();
    return () => { left = true; };
  }, [asked]);
  return useMemo(() => Object.entries(read).map(([path, lastActivity]) => ({ path, lastActivity })), [read]);
}
