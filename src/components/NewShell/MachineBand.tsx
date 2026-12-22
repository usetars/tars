'use client';

import { useEffect, useRef, useState } from 'react';
import { Activity, ChevronDown, ChevronUp, HardDrive, MemoryStick } from 'lucide-react';
import { Button, FloatingPanel } from '@/components/ui';
import { bandOf, dayOf } from '@/lib/machine-alerts';
import { useStore } from '@/store';
import type { MachineAlertsView } from '@/types/electron';

const ICON = { disk: HardDrive, memory: MemoryStick, swap: Activity } as const;
const INK = { warning: 'text-warning', danger: 'text-danger' } as const;
const MARK = { warning: 'bg-warning', danger: 'bg-danger' } as const;

/**
 * The machine's alert above the page, while its level is said (4.76 to 4.82 of design/b/shell-home.pen): its words are
 * cut, never its buttons. Today opens the day's alerts, with whom each reached. 48 tall and 22 over the page: the shell
 * takes both off the page's height (--band).
 */
export function MachineBand({ view }: { view: MachineAlertsView }) {
  const [open, setOpen] = useState(false);
  const band = useRef<HTMLElement>(null);
  const button = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const requestMore = useStore(s => s.requestMore);

  useEffect(() => {
    if (!open) return;
    const onPress = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!panel.current?.contains(at) && !button.current?.contains(at)) setOpen(false);
    };
    window.addEventListener('pointerdown', onPress, true);
    return () => window.removeEventListener('pointerdown', onPress, true);
  }, [open]);

  const said = bandOf(view);
  if (!said) return null;
  const Icon = ICON[said.signal];
  const day = dayOf(view);
  const Chevron = open ? ChevronUp : ChevronDown;
  return (
    <section ref={band} aria-label="Machine" className="h-12 mb-[22px] pl-4 pr-2 flex items-center gap-2.5 bg-card border border-border">
      <Icon aria-hidden className={`w-4 h-4 shrink-0 ${INK[said.tone]}`} />
      <p role="status" title={said.text} className={`flex-1 min-w-0 truncate text-[14px] ${INK[said.tone]}`}>{said.text}</p>
      {day.length > 0 && (
        <span ref={button} className="shrink-0">
          <Button size="sm" variant="ghost" active={open} aria-expanded={open} onClick={() => setOpen(v => !v)}>Today<Chevron aria-hidden className="w-3.5 h-3.5" /></Button>
        </span>
      )}
      <Button size="sm" className="shrink-0" onClick={() => requestMore('resources')}>Open Resources</Button>
      {open && day.length > 0 && (
        <FloatingPanel anchor={band} panelRef={panel} align="right" fitAnchor={false} takeFocus opener={button} onLeave={() => setOpen(false)} className="w-[520px] max-w-[calc(100vw-16px)] overflow-y-auto bg-card border border-border-accent">
          <div className="h-8 px-3 flex items-center justify-between text-text-muted">
            <span className="text-[13px] font-medium">Today</span>
            <span className="font-mono text-[11.5px]">{day.length} {day.length === 1 ? 'alert' : 'alerts'}</span>
          </div>
          <ul aria-label="Today's alerts">
            {day.map(a => (
              <li key={a.key} className="px-3 py-2.5 flex flex-col gap-1 border-t border-border">
                <p className="flex items-center gap-2.5">
                  <span aria-hidden className={`w-[7px] h-[7px] shrink-0 ${a.tone ? MARK[a.tone] : 'bg-text-muted'}`} />
                  <span className="shrink-0 font-mono text-[11.5px] text-text-muted">{a.clock}</span>
                  <span className="min-w-0 text-[14px] text-foreground">{a.title}</span>
                </p>
                <p className="pl-[17px] font-mono text-[12px] leading-[1.4] text-text-muted [overflow-wrap:anywhere]">{a.told}</p>
              </li>
            ))}
          </ul>
        </FloatingPanel>
      )}
    </section>
  );
}
