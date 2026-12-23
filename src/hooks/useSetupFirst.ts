'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { conversationsApi } from '@/lib/first-project';
import { SETUP_KEY, setupFinished } from '@/lib/setup-assistant';

/**
 * Whether the setup assistant takes the place of the page, and the way there: while no agent exists, in a Tars that has
 * the conversations' channels, until the assistant was gone through once (3.0.0, app/setup). Asked by each page a new
 * Tars can land on: Home, where the window starts, Workspace and Chats.
 */
export function useSetupFirst(noAgent: boolean): boolean {
  const router = useRouter();
  const [waits] = useState(() => typeof window !== 'undefined' && !!conversationsApi() && !setupFinished(localStorage.getItem(SETUP_KEY)));
  const opens = noAgent && waits;
  useEffect(() => { if (opens) router.replace('/setup'); }, [opens, router]);
  return opens;
}
