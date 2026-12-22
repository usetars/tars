import { cleanLine, clockOf } from './task-banner';

/**
 * What the window says of the machine's alerts (4.76 to 4.82 of design/b/shell-home.pen): the band above the page and
 * the day's list. Main raises them (services/machine-alerts.ts, PR 883); its channel is not in preload.ts yet, so its
 * shapes are the ones this window asks for, as components/Resources/contract.ts did.
 */

export type AlertSignal = 'disk' | 'memory' | 'swap';

export interface MachineAlert {
  at: string;
  signal: AlertSignal;
  /** The level crossed: GB free, % free, or MB a minute. */
  level: number;
  /** The figure that crossed it. */
  value: number;
  /** When its level was no longer said. */
  endedAt?: string;
  /** Each project's orchestrator: told at `at`, not told because of `why`, or still owed the note with neither. */
  told: Array<{ project: string; agentName: string | null; at?: string; afterTurn?: boolean; why?: 'no-orchestrator' | 'not-running' | 'busy' }>;
}

export interface MachineAlertsView {
  /** The levels said now. */
  said: { diskGb: number | null; memoryPct: number | null; swap: boolean };
  /** Free disk under which Tars starts no agent, in GB. */
  startFloorGb: number;
  /** Since local midnight, oldest first. */
  alerts: MachineAlert[];
}

export interface MachineAlertsApi {
  status: () => Promise<MachineAlertsView | null>;
  onChanged: (callback: (view: MachineAlertsView | null) => void) => () => void;
}

export type AlertTone = 'warning' | 'danger';

const num = (n: number) => String(Math.round(n * 10) / 10);
const perMinute = (mb: number) => (mb >= 1000 ? `${num(mb / 1000)} GB` : `${Math.round(mb)} MB`);
const toneOf = (signal: AlertSignal, level: number): AlertTone =>
  (signal === 'disk' && level <= 3) || (signal === 'memory' && level <= 5) ? 'danger' : 'warning';

type Told = MachineAlert['told'][number];
const nameOf = (t: Told) => cleanLine(t.agentName ?? '', 40);

/** "told Orion at 09:30", each with its own time when they differ; nothing while nobody was. */
function toldLine(told: Told[]): string | null {
  const reached = told.filter(t => t.at && nameOf(t));
  if (reached.length === 0) return null;
  if (reached.length > 2) return `told ${reached.length} orchestrators`;
  const [first, second] = reached;
  const clock = clockOf(first.at!);
  if (!second) return `told ${nameOf(first)} at ${clock}`;
  return clock === clockOf(second.at!)
    ? `told ${nameOf(first)} and ${nameOf(second)} at ${clock}`
    : `told ${nameOf(first)} at ${clock} and ${nameOf(second)} at ${clockOf(second.at!)}`;
}

type Now = { signal: AlertSignal; level: number; tone: AlertTone; alert: MachineAlert | undefined };

/** What is said now, the worst first, then the disk, the memory and the swap. */
function nowOf(view: MachineAlertsView): Now[] {
  const { diskGb, memoryPct, swap } = view.said;
  const levels: Array<[AlertSignal, number | null]> = [['disk', diskGb], ['memory', memoryPct], ['swap', swap ? 1000 : null]];
  const now = levels.flatMap(([signal, level]) => (level === null ? [] : [{
    signal, level, tone: toneOf(signal, level),
    // None when it was said before midnight: the day's list starts then.
    alert: view.alerts.findLast(a => a.signal === signal && !a.endedAt && (signal === 'swap' || a.level === level)),
  }]));
  return [...now.filter(n => n.tone === 'danger'), ...now.filter(n => n.tone !== 'danger')];
}

function headline({ signal, level, tone, alert }: Now, startFloorGb: number): string {
  if (signal === 'swap') return alert ? `Swapping fast: the swap grew ${perMinute(alert.value)} in a minute, past ${perMinute(alert.level)}` : 'Swapping fast';
  if (signal === 'memory') {
    const head = tone === 'danger' ? 'Memory is full' : 'Memory is nearly full';
    return alert ? `${head}: ${Math.round(alert.value)} % free, under ${num(level)} %` : `${head}: under ${num(level)} % free`;
  }
  const head = tone === 'danger' ? 'The disk is nearly full' : 'The disk is filling';
  const said = alert ? `${head}: ${num(alert.value)} GB free, under ${num(level)} GB` : `${head}: under ${num(level)} GB free`;
  return tone === 'danger' ? `${said} \u00b7 under ${num(startFloorGb)} GB Tars starts no agent` : said;
}

function beside({ signal, level, alert }: Now): string {
  if (signal === 'swap') return alert ? `and swap: ${perMinute(alert.value)} in a minute` : 'and swap';
  const unit = signal === 'disk' ? 'GB' : '%';
  if (!alert) return `and ${signal}: under ${num(level)} ${unit} free`;
  return `and ${signal}: ${signal === 'disk' ? num(alert.value) : Math.round(alert.value)} ${unit} free`;
}

/** The band, or null while nothing is said. */
export function bandOf(view: MachineAlertsView | null): { signal: AlertSignal; tone: AlertTone; text: string } | null {
  if (!view) return null;
  const [first, ...others] = nowOf(view);
  if (!first) return null;
  const rest = others.length > 0 ? others.map(beside) : [toldLine(first.alert?.told ?? [])];
  return { signal: first.signal, tone: first.tone, text: [headline(first, view.startFloorGb), ...rest].filter(Boolean).join(' \u00b7 ') };
}

const WHY: Record<NonNullable<Told['why']>, string> = { 'no-orchestrator': 'no orchestrator', 'not-running': 'not running', busy: 'at work all along' };

function toldRow(t: Told, withProject: boolean): string {
  const project = cleanLine(t.project.split(/[\\/]/).filter(Boolean).pop() ?? t.project, 60);
  const name = nameOf(t);
  const who = !name ? project : withProject ? `${name} (${project})` : name;
  if (t.at) return `${who} told at ${clockOf(t.at)}${t.afterTurn ? ', after its turn' : ''}`;
  return t.why ? `${who} not told: ${WHY[t.why] ?? 'the note did not go in'}` : `${who} will be told after its turn`;
}

function titleOf(a: MachineAlert): string {
  if (a.signal === 'swap') return `Swap grew ${perMinute(a.value)} in a minute`;
  return a.signal === 'disk' ? `Free disk under ${num(a.level)} GB: ${num(a.value)} GB` : `Free memory under ${num(a.level)} %: ${Math.round(a.value)} %`;
}

/** The day's alerts, the latest first; `tone` null for one that is over. */
export function dayOf(view: MachineAlertsView): Array<{ key: string; clock: string; tone: AlertTone | null; title: string; told: string }> {
  return view.alerts.map((a, i) => {
    const deeper = a.endedAt || a.signal === 'swap' ? undefined : view.alerts.slice(i + 1).find(b => b.signal === a.signal && b.level < a.level);
    const named = a.told.filter(t => nameOf(t)).length > 1;
    const parts = a.told.length > 0 ? a.told.map(t => toldRow(t, named)) : ['no project to tell'];
    if (a.endedAt) parts.push(`ended at ${clockOf(a.endedAt)}`);
    else if (deeper) parts.push(`replaced by the ${num(deeper.level)} ${a.signal === 'disk' ? 'GB' : '%'} alert at ${clockOf(deeper.at)}`);
    return { key: `${a.at} ${a.signal} ${a.level}`, clock: clockOf(a.at), tone: a.endedAt || deeper ? null : toneOf(a.signal, a.level), title: titleOf(a), told: parts.join(' \u00b7 ') };
  }).reverse();
}
