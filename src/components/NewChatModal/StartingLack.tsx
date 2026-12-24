'use client';

import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui';

/** What is missing for an agent to start, and the way to the programs (frames 18.51 and 18.53). `onLeave`: what was written is kept, and the dialog closed. */
export function StartingLack({ lack, onLeave }: { lack: string; onLeave: () => void }) {
  const router = useRouter();
  return (
    <>
      <span role="status" className="text-xs text-text-secondary">{lack}</span>
      <Button size="sm" onClick={() => { onLeave(); router.push('/setup?step=agents'); }}>Your agents</Button>
    </>
  );
}
