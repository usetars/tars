'use client';

import { useCallback, useMemo, useState } from 'react';
import type { PermissionDecisionEntry } from '@/types/electron';
import { Button, PanelCaption } from '@/components/ui';
import { decisionLine } from '@/lib/permission-decisions';
import { flat } from '@/lib/stop-line';
import { usePermissionDecisions } from '@/hooks/usePermissionDecisions';

const WORD_TONE = { allowed: 'text-status-running', denied: 'text-status-error' } as const;

/**
 * The decisions on one worker's questions, in its window's rail, newest first: allowed or denied and when, what, who
 * decided (its lead, the person, the delay, an owner's switch) and whether it reached the CLI (BAC-906). Frame:
 * `Permission asked of Tars · its lead answers`, its row `the window, its decisions`, and `Decisions · none yet`.
 */
export function AgentPermissionDecisions({ agentId }: { agentId: string }) {
  const { entries, loaded, error } = usePermissionDecisions({ agentId, limit: 50 });
  const now = new Date();
  if (!loaded) return null;
  return (
    <div data-permission-decisions={agentId} className="flex-1 min-h-0 overflow-y-auto">
      {error && <p className="px-[13px] py-3 text-[11.5px] text-muted-foreground break-words">The decisions could not be read: {error.replace(/[.\s]+$/, '')}.</p>}
      {!error && entries.length === 0 && <p className="px-[13px] py-3 text-[11.5px] text-text-secondary">No decision yet</p>}
      {entries.map(entry => {
        const l = decisionLine(entry, now);
        return (
          <div key={entry.id} data-permission-decision={entry.id} className="px-[13px] py-[9px] border-b border-border flex flex-col gap-0.5">
            <div className="flex items-center gap-2">
              <span className={`font-mono text-[11px] ${l.late ? 'text-status-waiting' : WORD_TONE[l.word]}`}>{l.word}</span>
              <span className="ml-auto font-mono text-[10.5px] text-muted-foreground text-right">{l.at}</span>
            </div>
            <p className="font-mono text-[11px] text-foreground truncate" title={l.what}>{l.what}</p>
            <p className="text-[11px] text-text-secondary truncate" title={l.who}>{l.who}</p>
            <p className={`font-mono text-[10.5px] truncate ${l.late ? 'text-status-waiting' : 'text-muted-foreground'}`} title={l.delivered}>{l.delivered}</p>
          </div>
        );
      })}
    </div>
  );
}

const PANEL_ROWS = 2;

/**
 * The decisions on a project's workers' questions, under the team on the new interface's project page: the newest
 * two, and Show all for the rest of the day (BAC-906). Frame: `Permission asked of Tars · new interface, its lead
 * answers`. Nothing is drawn while there is none.
 */
export function ProjectPermissionDecisions({ agentIds }: { agentIds: string[] }) {
  const key = agentIds.join('\n');
  const ids = useMemo(() => new Set(key ? key.split('\n') : []), [key]);
  const accept = useCallback((e: PermissionDecisionEntry) => ids.has(e.agentId), [ids]);
  const { entries, loaded } = usePermissionDecisions({ accept, limit: 100, enabled: ids.size > 0 });
  const [all, setAll] = useState(false);
  const now = new Date();
  const today = entries.filter(e => {
    const d = new Date(e.at);
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  });
  if (!loaded || today.length === 0) return null;
  const shown = all ? today : today.slice(0, PANEL_ROWS);
  return (
    <section aria-label="Decisions" data-project-decisions className="border border-border bg-card flex flex-col">
      <div className="px-4 pt-3 pb-2"><PanelCaption>Decisions</PanelCaption></div>
      {shown.map(entry => {
        const l = decisionLine(entry, now);
        return (
          <div key={entry.id} data-permission-decision={entry.id} className="px-4 py-[9px] border-t border-border flex flex-col gap-[3px]">
            <div className="flex items-center gap-2 min-w-0">
              <span className={`font-mono text-[10.5px] ${l.late ? 'text-status-waiting' : WORD_TONE[l.word]}`}>{l.word}</span>
              <span className="min-w-0 truncate text-[11.5px] text-foreground">{`${flat(entry.agentName) || 'an agent'} · ${flat(entry.tool)}`}</span>
              <span className="ml-auto shrink-0 font-mono text-[10.5px] text-muted-foreground text-right">{l.at}</span>
            </div>
            <p className="font-mono text-[11px] text-text-secondary truncate" title={l.what}>{flat(entry.subject) || flat(entry.tool)}</p>
            <p className={`text-[11px] truncate ${l.late ? 'text-status-waiting' : 'text-muted-foreground'}`} title={`${l.who} · ${l.delivered}`}>{l.late ? `${l.who} · ${l.delivered}` : l.who}</p>
          </div>
        );
      })}
      <div className="px-4 py-2.5 border-t border-border flex items-center gap-2">
        <span className="text-xs text-muted-foreground">{`${today.length} today`}</span>
        {today.length > PANEL_ROWS && (
          <Button size="sm" className="ml-auto" onClick={() => setAll(v => !v)}>{all ? 'Show fewer' : 'Show all'}</Button>
        )}
      </div>
    </section>
  );
}
