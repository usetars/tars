'use client';

import { useEffect, useState } from 'react';
import type { MessageSearchAnswer, SessionList } from '@/types/electron';

export interface KeptSearch<T> {
  /** The words this answers: other words are still being looked for. */
  query: string;
  /** null when main did not answer. */
  answer: T | null;
}

const NONE = { query: '', answer: null };
/** The most main gives of either. */
const MOST = 200;
/** The sessions whose messages are counted: a count reads a whole transcript, and few of the rows are looked at. */
const COUNTED = 20;
/** How long main is given to fill its index, or to count, before the same words are asked again. */
const AGAIN_MS = 2000;

const messages = async (query: string) => (await window.electronAPI?.search?.messages({ query, limit: MOST })) ?? null;
const sessions = async (query: string) => (await window.electronAPI?.sessions?.list({ query, limit: MOST, count: COUNTED })) ?? null;
const filling = (answer: MessageSearchAnswer) => answer.available && answer.filling;
const unread = (answer: SessionList) => answer.counting === true || answer.reading === true;

/** Asks main once the typing rests, and again while its answer is not whole; nothing is asked under two characters. */
function useKeptSearch<T>(typed: string, ask: (query: string) => Promise<T | null>, unfinished: (answer: T) => boolean): KeptSearch<T> {
  const [found, setFound] = useState<KeptSearch<T>>(NONE);
  const query = typed.trim();
  useEffect(() => {
    if (query.length < 2) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      let answer: T | null = null;
      try {
        answer = await ask(query);
      } catch (error) {
        console.error('search: what was kept was not read', error);
      }
      if (left) return;
      setFound({ query, answer });
      if (answer && unfinished(answer)) timer = setTimeout(() => void read(), AGAIN_MS);
    };
    timer = setTimeout(() => void read(), 150);
    return () => { left = true; clearTimeout(timer); };
  }, [query, ask, unfinished]);
  return found;
}

/** What was said in the chats, by its words. */
export const useMessageSearch = (typed: string): KeptSearch<MessageSearchAnswer> => useKeptSearch(typed, messages, filling);
/** The conversations the CLIs keep, by their titles. */
export const useSessionSearch = (typed: string): KeptSearch<SessionList> => useKeptSearch(typed, sessions, unread);
