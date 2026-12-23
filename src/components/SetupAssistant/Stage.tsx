'use client';

import { useEffect, useState } from 'react';
import type { stepRows } from '@/lib/setup-assistant';
import { SCENES, type SceneName, type SquareKind } from './scenes';

const KINDS: Record<SquareKind, string> = {
  lit: 'fill-accent', ink: 'fill-text-secondary', dim: 'fill-accent-dim', faint: 'fill-border-accent', ring: 'fill-none stroke-border-accent',
};

/** The mark, as the app's icon draws it: sixteen squares of the accent. */
function Mark() {
  return (
    <svg aria-hidden viewBox="0 0 19 19" className="w-[19px] h-[19px] fill-accent">
      {Array.from({ length: 16 }, (_, i) => <rect key={i} x={(i % 4) * 5} y={Math.floor(i / 4) * 5} width={4} height={4} />)}
    </svg>
  );
}

/** The assistant's left panel: the step's still picture, the steps, and which Tars this is. */
export function Stage({ scene, rows }: { scene: SceneName; rows: ReturnType<typeof stepRows> }) {
  const [version, setVersion] = useState('');
  useEffect(() => {
    window.electronAPI?.app?.getVersion().then(r => setVersion(r?.version ?? ''), () => {});
  }, []);
  const computer = window.electronAPI?.platform === 'darwin' ? 'This Mac' : 'This computer';
  return (
    <aside className="relative w-[400px] min-[1600px]:w-[600px] min-[2560px]:w-[900px] shrink-0 flex flex-col px-7 pt-7 pb-6 bg-secondary border-r border-border overflow-y-auto">
      <p className="h-9 shrink-0 flex items-center gap-3 text-[20px] font-semibold tracking-[-0.3px] text-foreground"><Mark />Tars</p>
      <svg
        aria-hidden data-scene={scene} viewBox="0 0 512 512"
        className="mt-2 min-[1600px]:mt-7 min-[2560px]:mt-14 mx-auto shrink w-[357px] h-[357px] min-[1600px]:w-[504px] min-[1600px]:h-[504px] min-[2560px]:w-[714px] min-[2560px]:h-[714px] min-h-0"
      >
        {SCENES[scene].flatMap(([kind, side, at]) => {
          const xy = at.split(' ').map(Number);
          return xy.filter((_, i) => i % 2 === 0).map((x, i) => (
            <rect key={`${kind}${side}-${x}-${xy[2 * i + 1]}`} x={x} y={xy[2 * i + 1]} width={side} height={side} strokeWidth={kind === 'ring' ? 2 : 0} className={KINDS[kind]} />
          ));
        })}
      </svg>
      <ol aria-label="Steps" className="mt-5 min-[1600px]:mt-11 min-[2560px]:mt-[54px] shrink-0 flex flex-col gap-0.5">
        {rows.map(row => (
          <li
            key={row.id} data-setup-step={row.id} aria-current={row.current ? 'step' : undefined}
            className={`h-7 flex items-center justify-between gap-2 px-2.5 font-mono text-[13px] ${row.current ? 'bg-accent-dim text-accent-ink font-medium' : 'text-text-secondary'}`}
          >
            <span className="whitespace-pre">{row.text}</span>
            <span className="text-[11.5px] font-normal text-text-muted">{row.word}</span>
          </li>
        ))}
      </ol>
      <p data-volatile className="mt-auto pt-4 shrink-0 font-mono text-[11.5px] text-text-muted">{version ? `${computer} · Tars ${version}` : computer}</p>
    </aside>
  );
}
