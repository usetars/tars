/**
 * The scheduled runs of a repository's default branch, for the CI watch (ci-watch.ts), which decides and tells.
 *
 * GitHub leaves them out of a commit's checks, so a red one is seen nowhere else, and one that does not come leaves
 * nothing at all. How often one is due is read where it is set, the `cron` lines of its workflow on the default branch.
 * What was seen in the past would not do: a repository just scheduled has no past, and one that stopped has a wrong one.
 *
 * Nothing is watched in a repository with no schedule, with Actions off, or for a workflow that is not active. An answer
 * that cannot be read throws: the caller changes nothing, and never takes it for a night that did not come.
 */

/** A workflow of the default branch that has a schedule. */
export interface Night {
  path: string;
  name: string;
  /** The longest time between two of its starts; unknown, it is never said not to have come. */
  everyMs?: number;
  /** Its last run that ended. */
  last?: { id: number; end: string; endedAt: number; commit: string };
  /** The last one that ended well, among the last ten. */
  lastGreen?: number;
}

// ── How often ───────────────────────────────────────────────────────────────

/** The `cron` lines of a workflow; undefined for one with no schedule. */
export function cronsOf(workflow: string): string[] | undefined {
  const text = workflow.replace(/^\s*#.*$/gm, '');
  if (!/(?:^|[\s{,])["']?schedule["']?\s*:/.test(text)) return undefined;
  const crons = [...text.matchAll(/\bcron["']?\s*:\s*(?:'([^']*)'|"([^"]*)"|([^#\n}\]]+))/g)].map(m => (m[1] ?? m[2] ?? m[3]).trim());
  return crons.length ? crons : undefined;
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const WEEKDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

/** One field of a cron line: any, `5`, `1-5`, every sixth, `1,15`, a name. Undefined when it cannot be read. */
function fieldOf(field: string, min: number, max: number, names: string[] = []): Set<number> | undefined {
  const value = (s: string) => (names.includes(s) ? names.indexOf(s) + min : /^\d+$/.test(s) ? Number(s) : NaN);
  const out = new Set<number>();
  for (const part of field.toUpperCase().split(',')) {
    const m = /^(\*|[A-Z0-9]+)(?:-([A-Z0-9]+))?(?:\/(\d+))?$/.exec(part);
    if (!m) return undefined;
    const from = m[1] === '*' ? min : value(m[1]);
    const to = m[2] ? value(m[2]) : m[1] === '*' || m[3] ? max : from;
    const step = Number(m[3] ?? 1);
    if (!(from >= min && to <= max && from <= to && step > 0)) return undefined;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

interface Cron { minutes: number[]; on: (day: Date) => boolean }

function cronOf(line: string): Cron | undefined {
  const fields = line.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const minute = fieldOf(fields[0], 0, 59);
  const hour = fieldOf(fields[1], 0, 23);
  const date = fieldOf(fields[2], 1, 31);
  const month = fieldOf(fields[3], 1, 12, MONTHS);
  const weekday = fieldOf(fields[4], 0, 7, WEEKDAYS);
  if (!minute || !hour || !date || !month || !weekday) return undefined;
  if (weekday.has(7)) weekday.add(0);
  // Cron's own rule: a date and a weekday both given, either one will do.
  const either = !fields[2].startsWith('*') && !fields[4].startsWith('*');
  return {
    minutes: [...hour].flatMap(h => [...minute].map(m => h * 60 + m)),
    on: (day) => {
      const [byDate, byWeekday] = [date.has(day.getUTCDate()), weekday.has(day.getUTCDay())];
      return month.has(day.getUTCMonth() + 1) && (either ? byDate || byWeekday : byDate && byWeekday);
    },
  };
}

const gaps = new Map<string, number | undefined>();

/** The longest time between two starts of these cron lines together, over two years; undefined when one cannot be read. */
export function longestGapMs(lines: string[]): number | undefined {
  const key = lines.join('\n');
  if (gaps.has(key)) return gaps.get(key);
  const crons = lines.map(cronOf);
  let before: number | undefined;
  let longest = 0;
  for (let n = 0; n < 800 && crons.every(Boolean); n++) {
    const day = new Date(Date.UTC(2027, 0, 1 + n));
    for (const minute of crons.flatMap(c => (c!.on(day) ? c!.minutes : [])).sort((a, b) => a - b)) {
      const at = n * 1440 + minute;
      if (before !== undefined) longest = Math.max(longest, at - before);
      before = at;
    }
  }
  gaps.set(key, longest ? longest * 60_000 : undefined);
  return gaps.get(key);
}

// ── What GitHub answers ─────────────────────────────────────────────────────

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? v as Json : {});
const list = (v: unknown, what: string): Json[] => { if (!Array.isArray(v)) throw new Error(`GitHub gave no ${what}`); return v.map(obj); };
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The scheduled workflows of this repository's default branch. One read of `gh` with no schedule, else three and one more each. */
export async function readNights(repo: string, branch: string, gh: (args: string[]) => Promise<string>): Promise<Night[]> {
  const ask = async (...args: string[]) => obj(JSON.parse(await gh(['api', ...args])));
  const [owner, name] = repo.split('/');
  const files = await ask('graphql', '-f', `query=query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { `
    + 'object(expression: "HEAD:.github/workflows") { ... on Tree { entries { name object { ... on Blob { text } } } } } } }');
  const repository = obj(files.data).repository;
  if (!repository) throw new Error('GitHub gave no repository');
  const folder = obj(repository).object;
  if (!folder || typeof folder !== 'object') return [];
  const crons = new Map<string, string[]>();
  for (const entry of list(obj(folder).entries, 'workflow file')) {
    const found = cronsOf(str(obj(entry.object).text));
    if (found) crons.set(`.github/workflows/${str(entry.name)}`, found);
  }
  if (!crons.size) return [];

  const actions = await ask(`repos/${repo}/actions/permissions`);
  if (actions.enabled === false) return [];
  // Refused to this account: whether Actions is on is not known, so a run that did not come may be one nobody expects.
  const known = actions.enabled === true;
  if (!known && !['403', '404'].includes(str(actions.status))) throw new Error('GitHub did not say whether Actions is on');

  const nights: Night[] = [];
  for (const workflow of list((await ask(`repos/${repo}/actions/workflows?per_page=100`)).workflows, 'workflow')) {
    const lines = crons.get(str(workflow.path));
    if (!lines || workflow.state !== 'active' || typeof workflow.id !== 'number') continue;
    const runs = list((await ask(`repos/${repo}/actions/workflows/${workflow.id}/runs?event=schedule&branch=${encodeURIComponent(branch)}&status=completed&per_page=10`)).workflow_runs, 'run')
      .map(r => ({ id: Number(r.id), end: /^[a-z_]+$/.test(str(r.conclusion)) ? str(r.conclusion) : 'unknown', endedAt: Date.parse(str(r.updated_at)), commit: str(r.head_sha) }))
      .filter(r => Number.isSafeInteger(r.id) && Number.isFinite(r.endedAt))
      .sort((a, b) => b.id - a.id);
    nights.push({
      path: str(workflow.path), name: str(workflow.name) || str(workflow.path),
      everyMs: known ? longestGapMs(lines) : undefined, last: runs[0], lastGreen: runs.find(r => r.end === 'success')?.id,
    });
  }
  return nights;
}
