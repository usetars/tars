'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

const COLOURS = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
/** How many repositories are asked at once: each question starts a git. */
const AT_ONCE = 4;

/** The branch a folder is on, or '' for one that is no repository. */
async function branchOf(path: string): Promise<string> {
  try {
    const answer = await window.electronAPI?.shell?.branch(path);
    return answer?.success ? (answer.output ?? '').replace(COLOURS, '').replace(/\r/g, '').trim() : '';
  } catch (error) {
    console.error('projects: a branch was not read', error);
    return '';
  }
}

/** The branch of each folder, read once each while the page is open; `read` asks one again. */
export function useBranches(paths: readonly string[]): { branches: Record<string, string>; read: (path: string) => Promise<void> } {
  const [branches, setBranches] = useState<Record<string, string>>({});
  const asked = useRef(new Set<string>());
  const read = useCallback(async (path: string) => {
    const branch = await branchOf(path);
    setBranches(all => ({ ...all, [path]: branch }));
  }, []);
  // The folders by their names: the list is made again at every reading of the chats.
  const folders = paths.join('\n');
  useEffect(() => {
    const left = folders.split('\n').filter(path => path && !asked.current.has(path));
    left.forEach(path => asked.current.add(path));
    const next = async (): Promise<void> => {
      const path = left.shift();
      if (path) { await read(path); await next(); }
    };
    for (let i = 0; i < AT_ONCE; i += 1) void next();
  }, [folders, read]);
  return { branches, read };
}
