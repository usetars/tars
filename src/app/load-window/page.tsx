'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

/**
 * 2.1.0 has no Load window page (the owner, 01/12): its address goes to the Dashboard, so that nothing leads to
 * `components/LoadWindow`. The route itself stays, the main process listing it among the app's (health/pages.ts).
 */
export default function LoadWindow() {
  const router = useRouter();
  useEffect(() => { router.replace('/'); }, [router]);
  return null;
}
