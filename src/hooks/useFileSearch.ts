'use client';

import { useEffect, useState } from 'react';

export interface FileSearch {
  /** The words this answers: other words are still being looked for. */
  query: string;
  answers: Array<{ root: string; files: string[] }>;
  /** The projects whose files could not be read. */
  unread: string[];
  /** A project had more than main gives. */
  more: boolean;
}

/** What main stops at, for one project (`project:search-files`). */
const MOST = 50;
const NONE: FileSearch = { query: '', answers: [], unread: [], more: false };

/** The files whose name holds the query, in each of these folders; nothing is asked under two characters. */
export function useFileSearch(typed: string, roots: string[]): FileSearch {
  const [found, setFound] = useState<FileSearch>(NONE);
  const query = typed.trim();
  // The folders by their names: the list is made again at every reading of the chats.
  const folders = roots.join('\n');
  useEffect(() => {
    if (query.length < 2 || !folders) return;
    let left = false;
    // Main walks the folders: it is asked once the typing rests.
    const timer = setTimeout(async () => {
      const read = await Promise.all(folders.split('\n').map(async root => {
        try {
          const answer = await window.electronAPI?.project?.searchFiles(root, query);
          return { root, files: answer?.success ? answer.files ?? [] : null };
        } catch (error) {
          console.error('search: the files of a project were not read', error);
          return { root, files: null };
        }
      }));
      if (left) return;
      const answers = read.flatMap(({ root, files }) => (files ? [{ root, files }] : []));
      setFound({ query, answers, unread: read.filter(r => !r.files).map(r => r.root), more: answers.some(a => a.files.length >= MOST) });
    }, 150);
    return () => { left = true; clearTimeout(timer); };
  }, [query, folders]);
  return found;
}
