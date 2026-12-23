'use client';

import { useState } from 'react';
import { FieldError, Input, Label, SegmentedControl } from '@/components/ui';
import { choiceOf, clockTime, expressionOf, scheduleWords, WEEK, type ScheduleChoice } from '@/app/crons/schedule-choice';

/**
 * When a schedule runs, in its dialog (frames 10.09 to 10.11, 10.30 and 10.31 of design/b/schedules.pen). Two of them,
 * with the same props, so that the dialog takes either: the three choices, which it uses, and the notation typed.
 */
export interface ScheduleFieldProps {
  /** What the schedule is when the dialog opens, in Hermes's notation. */
  initial: string;
  /** What Hermes would take now; null while it says no schedule. Never called while nobody touched it. */
  onChange: (expression: string | null) => void;
  /** Hermes refused it. */
  refused?: boolean;
}

const CHOICES = [
  { value: 'day', label: 'Every day at' },
  { value: 'week', label: 'Every week on' },
  { value: 'minutes', label: 'Every … minutes' },
] as const;

type Kind = ScheduleChoice['kind'];

/** One the three choices cannot say is written above them, none of the three chosen, and stays until one is. */
export function ScheduleChoices({ initial, onChange, refused = false }: ScheduleFieldProps) {
  const [start] = useState(() => choiceOf(initial));
  const [kind, setKind] = useState<Kind | null>(start?.kind ?? null);
  const [time, setTime] = useState(start && start.kind !== 'minutes' ? start.time : '09:00');
  const [days, setDays] = useState(start?.kind === 'week' ? start.days : [1]);
  const [every, setEvery] = useState(String(start?.kind === 'minutes' ? start.every : 30));

  const say = (next: { kind: Kind; time?: string; days?: number[]; every?: string }) => {
    const said = { time, days, every, ...next };
    onChange(expressionOf(
      said.kind === 'minutes' ? { kind: 'minutes', every: Number(said.every || NaN) }
        : said.kind === 'week' ? { kind: 'week', days: said.days, time: said.time }
          : { kind: 'day', time: said.time },
    ));
  };
  const toggleDay = (day: number) => {
    const next = days.includes(day) ? days.filter(one => one !== day) : [...days, day];
    // A week with no day is no schedule: the last one stays.
    if (!next.length) return;
    setDays(next);
    say({ kind: 'week', days: next });
  };
  const tooOften = kind === 'minutes' && expressionOf({ kind, every: Number(every || NaN) }) === null;

  return (
    <div>
      <Label>Schedule</Label>
      {!start && <p className="h-10 px-0.5 flex items-center text-[15px] text-text-secondary">{scheduleWords({ schedule: initial })}</p>}
      <div className="flex items-center justify-between gap-4">
        <SegmentedControl<Kind | ''>
          ariaLabel="Schedule"
          size="md"
          className="border border-border-accent"
          options={CHOICES}
          // None of the three is chosen while the schedule is one they cannot say.
          value={kind ?? ''}
          onChange={next => { if (next) { setKind(next); say({ kind: next }); } }}
        />
        {kind && (
          <div className="w-[120px] shrink-0">
            {kind === 'minutes' ? (
              <Input
                aria-label="Minutes"
                inputMode="numeric"
                value={every}
                error={tooOften || refused}
                onChange={e => { setEvery(e.target.value); say({ kind, every: e.target.value }); }}
              />
            ) : (
              <Input
                aria-label="Time"
                value={time}
                error={!clockTime(time) || refused}
                onChange={e => { setTime(e.target.value); say({ kind, time: e.target.value }); }}
              />
            )}
          </div>
        )}
      </div>
      {kind === 'week' && (
        <div role="group" aria-label="Days" className="mt-2 flex gap-2">
          {WEEK.map(({ day, short }) => {
            const on = days.includes(day);
            return (
              <button
                key={day}
                type="button"
                aria-pressed={on}
                onClick={() => toggleDay(day)}
                className={`flex-1 h-10 border border-border-accent text-[14px] cursor-pointer transition-colors ${on ? 'bg-accent-dim text-accent-ink' : 'text-text-secondary hover:text-foreground hover:bg-secondary'}`}
              >
                {short}
              </button>
            );
          })}
        </div>
      )}
      {tooOften && <div className="text-right"><FieldError>At least 1 minute.</FieldError></div>}
    </div>
  );
}

/** The notation itself, typed (10.31). */
export function ScheduleTyped({ initial, onChange, refused = false }: ScheduleFieldProps) {
  const [typed, setTyped] = useState(initial);
  return (
    <div>
      <Label>Schedule</Label>
      <Input aria-label="Schedule" mono value={typed} error={refused} onChange={e => { setTyped(e.target.value); onChange(e.target.value.trim() || null); }} />
    </div>
  );
}
