import type { ReactNode, Ref } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { Button } from '@/components/ui';
import { askLines } from '@/lib/home';
import type { QuestionField } from '@/lib/permission-ask';

/**
 * The band of an agent that asks (5.01, 5.08, 5.21, 5.26 of design/b/shell-home.pen): its mark and what it asks, then
 * its answers. The agent's name is cut before what it asks, the words before the answers, and an answer never.
 */
export function AskBand({ id, mark, name, what, children, answers }: { id: string; mark: ReactNode; name: string; what: string; children?: ReactNode; answers: ReactNode }) {
  return (
    <section aria-label={`${name} ${what}`} data-home-ask={id} className="shrink-0 flex items-center gap-3 px-7 py-6 max-[899px]:px-4 max-[899px]:py-3 bg-accent-dim">
      <div className="flex-1 min-w-0 flex flex-col gap-2">
        <h2 className="flex items-center gap-2.5 min-w-0 text-lg leading-[1.45] font-semibold text-accent-ink">
          {mark}
          <span className="min-w-0 truncate" title={name}>{name}</span>
          <span className="shrink-0 max-w-[75%] truncate">{what}</span>
        </h2>
        {children}
      </div>
      <div className="shrink-0 flex items-center gap-3">{answers}</div>
    </section>
  );
}

/** The call as the card reads it: its main field's lines, then each other field under its name, an empty one said. */
export function callLines(fields: QuestionField[]): string[] {
  const [main, ...rest] = fields;
  return [...(main?.lines ?? []), ...rest.flatMap(f => (f.size === 'empty' ? [`${f.name}: empty`] : [`${f.name}:`, ...f.lines]))];
}

export interface AskCardProps {
  id: string;
  card: { mark: ReactNode; name: string; what: string; primary: boolean };
  /** The call, line by line; null while its whole is read. */
  lines: string[] | null;
  /** Every line of the closed card is drawn whole, as measured. */
  fits: boolean;
  /** Main's view does not hold it whole. */
  cut: boolean;
  open: boolean;
  onOpen: (open: boolean) => void;
  linesRef: Ref<HTMLElement>;
  withheld: string | null;
  /** No Allow at all: withheld, or refused as such. */
  noAllow: boolean;
  busy: boolean;
  late: ReactNode;
  /** What main said of a refused answer, why the call is asked, who else may answer it. */
  notes: ReactNode;
  readFailed: ReactNode;
  takeBack: ReactNode;
  onAllow: () => void;
  onDecline: () => void;
}

/**
 * A permission Tars holds, answered from Home. Allow once waits for the call to be on screen whole: what is allowed is
 * what was read (the rule of the notice it is drawn for, PermissionAskNotice, which works out all it is given).
 */
export function AskCard({ id, card, lines, fits, cut, open, onOpen, linesRef, withheld, noAllow, busy, late, notes, readFailed, takeBack, onAllow, onDecline }: AskCardProps) {
  const { shown, more } = askLines(lines ?? [], open);
  const whole = lines !== null && (open || (more === 0 && fits && !cut));
  const count = lines?.length ?? 0;
  return (
    <AskBand
      id={id}
      mark={card.mark}
      name={card.name}
      what={card.what}
      answers={late ? null : (
        <>
          {takeBack}
          <Button size="lg" disabled={busy} onClick={onDecline}>Decline</Button>
          {!noAllow && (
            <Button size="lg" variant={card.primary ? 'primary' : undefined} disabled={busy} disabledReason={whole ? undefined : open ? 'Tars is reading the whole call' : 'Show all of it first'} onClick={onAllow}>
              Allow once
            </Button>
          )}
        </>
      )}
    >
      {late || (
        <>
          <div ref={linesRef as Ref<HTMLDivElement>} data-ask-call className={`font-mono text-[13.5px] leading-[1.45] text-foreground select-text ${open ? 'max-h-[40vh] overflow-y-auto' : ''}`}>
            {shown.map((line, i) => (
              <span key={i} className={`block ${open ? 'whitespace-pre-wrap [overflow-wrap:anywhere]' : 'whitespace-pre truncate'}`}>
                {line || ' '}{withheld !== null && i === shown.length - 1 && <span className="text-text-muted"> · withheld</span>}
              </span>
            ))}
            {lines === null && !readFailed && <span className="block text-text-muted">Reading the whole call</span>}
          </div>
          {withheld && <p className="text-sm text-text-secondary [overflow-wrap:anywhere]">{withheld}</p>}
          {readFailed}
          {notes}
          {withheld === null && (open || !whole) && (
            <div className="flex items-center gap-2 -ml-3">
              <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => onOpen(!open)}>
                {open ? <ChevronUp aria-hidden className="w-[15px] h-[15px]" /> : <ChevronDown aria-hidden className="w-[15px] h-[15px]" />}
                {open ? 'Show less' : 'Show all'}
              </Button>
              {count > 1 && <span className="font-mono text-[11.5px] text-text-muted">{count} lines{more > 0 ? ` · ${more} more` : ''}</span>}
            </div>
          )}
        </>
      )}
    </AskBand>
  );
}
