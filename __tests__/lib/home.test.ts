import { describe, it, expect } from 'vitest';
import { blockedReason } from '../../src/lib/blocked-reason';
import { agentSays, askLines, asksOf, dayWords, homeLine, homeProject, homeTeam, homeTitle, othersThatAsk, rowAction } from '../../src/lib/home';
import { countsOf } from '../../src/lib/project-counts';
import type { AgentStatus, ChatView } from '../../src/types/electron';

/**
 * What Home says of a project (src/lib/home.ts). Frames: 5.01 to 5.28 of design/b/shell-home.pen. Written before the
 * code. How it can fail:
 * 1. the title counts another set than the line under it: "at work" is who works and who asks, never who rests or wakes;
 * 2. one agent reads "One agents", or a large team spells no number;
 * 3. an ask has no card: a question, a permission left to the CLI's own dialog, one in a chat and not in the team;
 * 4. two asks are not in the order they came, the oldest on top, or a date that does not parse moves them about;
 * 5. a chat's ask carries its runner's name, which the sidebar does not show, and not the chat's title;
 * 6. a card says "run a command" for a file, or does not say a read is outside the project; a folder that only starts
 *    like the project's (atlas-api-old) passes for inside it; a worktree of the agent's passes for outside;
 * 7. an answer is offered on a question Tars does not hold: only its agent can take it;
 * 8. another project's ask is a card here, or its line is missing, or this project's own is repeated as a line;
 * 9. a long call says the wrong number of lines left, or hides one line behind "1 more" it could have shown;
 * 10. an agent's line says its task while it is stopped, asleep, waking, in error or asking;
 * 11. a rest with nothing done prints "Last: undefined", a working agent with no task prints an empty line;
 * 12. the project shown is one that is gone, or changes by itself while agents work elsewhere;
 * 13. the team is not the sidebar's: the orchestrator is a row as well as the conversation, a pinned chat is gone,
 *     one put away is back while it does nothing or missing while it works, or another project's is there;
 * 14. a row offers Restart on an agent that did not fail, or on one no terminal is left for, where it fails again;
 * 15. an agent whose CLI says it is signed out says it twice, "Is not signed in: Signed out: run /login";
 * 16. Tars's own words for it are not the ones of every other page, "not signed in";
 * 17. a sentence of Tars's for what blocks an agent says "terminal", which the window shows nowhere, not what to open.
 */

const NOW = Date.parse('2026-12-22T10:00:00.000Z');
const before = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const ATLAS = '/p/atlas-api';

const agent = (o: Partial<AgentStatus>): AgentStatus => ({
  id: 'a', name: 'Backend', status: 'idle', provider: 'claude', role: 'worker', projectPath: ATLAS, skills: [], output: [],
  createdAt: before(900), lastActivity: before(1), ...o,
} as AgentStatus);
const ask = (tool: string, fields: Record<string, string>, o: Partial<NonNullable<AgentStatus['permissionAsk']>> = {}): Partial<AgentStatus> => ({
  status: 'waiting',
  permissionAsk: { tool, askedAt: before(5), until: before(-25), subject: Object.values(fields)[0] ?? tool, fields, fingerprint: 'f', ...o },
});
const chat = (o: Partial<ChatView>): ChatView => ({ id: 'c', projectPath: ATLAS, number: 2, title: 'Release notes', runnerId: null, runner: null, lastActivityAt: before(60), ...o } as ChatView);

describe('homeTitle and homeLine', () => {
  const said = (...agents: AgentStatus[]) => [homeTitle(countsOf(agents, ATLAS)), homeLine(countsOf(agents, ATLAS), agents, ATLAS, NOW)];
  const working = (id: string) => agent({ id, status: 'running' });

  it('counts who works and who asks as at work, and nobody else (1)', () => {
    expect(said(working('1'), working('2'), agent({ id: '3', ...ask('Bash', { command: 'ls' }) }), agent({ id: '4', restSince: before(40) })))
      .toEqual(['Three agents at work.', '1 asks you · 2 working']);
    expect(said(working('1'), agent({ id: '2', status: 'idle', waking: { by: 'Orion', via: 'message', since: before(1) } })))
      .toEqual(['One agent at work.', '1 working · 1 waking']);
  });

  it('says one agent, and a number past twelve in figures (2)', () => {
    expect(said(working('1'))[0]).toBe('One agent at work.');
    expect(said(...Array.from({ length: 12 }, (_, i) => working(`${i}`)))[0]).toBe('Twelve agents at work.');
    expect(said(...Array.from({ length: 13 }, (_, i) => working(`${i}`)))[0]).toBe('13 agents at work.');
  });

  it('says when the last turn ended once nobody works, from the latest rest that parses (1)', () => {
    expect(said(agent({ id: '1', restSince: before(120) }), agent({ id: '2', restSince: before(40) }), agent({ id: '3', restSince: 'soon' })))
      .toEqual(['No agent at work.', '3 idle · last turn 40m ago']);
    expect(said(agent({ id: '1', restSince: before(0) }))[1]).toBe('1 idle · last turn just now');
    expect(said(agent({ id: '1' }))[1]).toBe('1 idle');
  });

  it('says no agent yet for a project with none', () => {
    expect(said()).toEqual(['No agent yet.', '']);
  });
});

describe('asksOf', () => {
  it('gives each ask of the project its card, the oldest on top, a date that does not parse last (3, 4)', () => {
    const cards = asksOf([
      agent({ id: 'late', name: 'QA', ...ask('Bash', { command: 'ls' }, { askedAt: before(1) }) }),
      agent({ id: 'odd', name: 'Notes', ...ask('Bash', { command: 'ls' }, { askedAt: 'soon' }) }),
      agent({ id: 'question', name: 'Docs', status: 'waiting', waitingOn: { kind: 'question', text: 'Keep the old route?' }, dialogSince: before(9) }),
      agent({ id: 'dialog', name: 'Scout', status: 'waiting', waitingOn: { kind: 'permission', text: 'Bash: npm ci' }, dialogSince: before(3) }),
      agent({ id: 'prompt', status: 'waiting', restSince: before(8) }),
      agent({ id: 'elsewhere', projectPath: '/p/other', ...ask('Bash', { command: 'ls' }) }),
    ], [], ATLAS);
    expect(cards.map(card => [card.agent.id, card.kind, card.title])).toEqual([
      ['question', 'question', 'Docs asks a question'],
      ['dialog', 'dialog', 'Scout asks permission'],
      ['late', 'permission', 'QA asks to run a command'],
      ['odd', 'permission', 'Notes asks to run a command'],
    ]);
    expect(cards[0].text).toBe('Keep the old route?');
    expect(cards[1].text).toBe('Bash: npm ci');
  });

  it('names a chat by its title, and Main by its orchestrator (5)', () => {
    const agents = [
      agent({ id: 'r', name: 'chat runner 2', kind: 'chat', ...ask('Bash', { command: 'ls' }) }),
      agent({ id: 'orion', name: 'Orion', role: 'orchestrator', ...ask('Bash', { command: 'ls' }, { askedAt: before(2) }) }),
    ];
    const chats = [chat({ id: 'c2', runnerId: 'r', runner: { id: 'r' } as ChatView['runner'] }), chat({ id: 'c1', number: 1, title: 'Main', runnerId: 'orion', runner: { id: 'orion', name: 'Orion' } as ChatView['runner'] })];
    expect(asksOf(agents, chats, ATLAS).map(card => card.title)).toEqual(['Release notes asks to run a command', 'Orion asks to run a command']);
  });

  it.each([
    ['Bash', { command: 'ls' }, 'asks to run a command'],
    ['run_shell_command', { command: 'ls' }, 'asks to run a command'],
    ['Write', { file_path: `${ATLAS}/a.ts`, content: 'x' }, 'asks to change a file'],
    ['Edit', { file_path: '/etc/hosts' }, 'asks to change a file outside atlas-api'],
    ['Read', { file_path: `${ATLAS}/src/a.ts` }, 'asks to read a file'],
    ['Read', { file_path: '/p/harbor/src/ledger.ts' }, 'asks to read outside atlas-api'],
    ['Read', { file_path: '/p/atlas-api-old/a.ts' }, 'asks to read outside atlas-api'],
    ['Read', { file_path: `${ATLAS}/../harbor/a.ts` }, 'asks to read outside atlas-api'],
    ['Read', { file_path: '/trees/inbox/a.ts' }, 'asks to read a file'],
    ['Read', { file_path: 'src/a.ts' }, 'asks to read a file'],
    ['WebFetch', { url: 'https://example.com' }, 'asks to open a web page'],
    ['mcp__linear__CreateIssue', { title: 'x' }, 'asks to use mcp__linear__CreateIssue'],
  ])('says what %s %o does (6)', (tool, fields, words) => {
    expect(asksOf([agent({ worktreePath: '/trees/inbox', ...ask(tool, fields as Record<string, string>) })], [], ATLAS)[0].title).toBe(`Backend ${words}`);
  });

  it('knows a Windows path inside its project, whatever its case and its slashes (6)', () => {
    const here = 'C:\\Users\\me\\atlas-api';
    const of = (file_path: string) => asksOf([agent({ projectPath: here, ...ask('Read', { file_path }) })], [], here)[0].title;
    expect(of('c:/Users/me/atlas-api/src/a.ts')).toBe('Backend asks to read a file');
    expect(of('C:\\Users\\me\\harbor\\a.ts')).toBe('Backend asks to read outside atlas-api');
  });

  it('never says Tars holds a question it does not hold (7)', () => {
    const left = agent({ status: 'waiting', permissionAsk: undefined, waitingOn: undefined });
    expect(asksOf([left], [], ATLAS)[0]).toMatchObject({ kind: 'dialog', title: 'Backend asks you', text: '' });
    // Running again, a copy may still carry the question it was allowed on.
    expect(asksOf([agent({ ...ask('Bash', { command: 'ls' }), status: 'running' })], [], ATLAS)).toEqual([]);
  });
});

describe('an agent whose CLI is not signed in', () => {
  it('is said "not signed in", here and as another project\'s line (16)', () => {
    const out = agent({ status: 'running', programStatus: { state: 'blocked', kind: 'auth', at: before(1) } });
    expect(asksOf([out], [], ATLAS)[0].title).toBe('Backend is not signed in');
    expect(othersThatAsk([out], [], '/p/another')[0].title).toBe('Backend is not signed in');
  });

  it('says what to open, whatever blocks it, when its CLI says nothing (17)', () => {
    const line = (kind: 'permission' | 'question' | 'auth') => blockedReason({ programStatus: { state: 'blocked', kind, at: before(1) } })?.line;
    expect([line('permission'), line('question'), line('auth')]).toEqual([
      'Asks permission: open this agent to answer', 'Asks a question: open this agent to answer', 'Not signed in: open this agent to sign in',
    ]);
  });
});

describe('othersThatAsk', () => {
  it('gives one line to each other project that asks, with its oldest ask, and none to this one (8)', () => {
    const agents = [
      agent({ id: '1', ...ask('Bash', { command: 'ls' }) }),
      agent({ id: '2', name: 'Docs Writer', projectPath: '/p/harbor-billing', ...ask('Write', { file_path: '/p/harbor-billing/a' }) }),
      agent({ id: '3', name: 'Tester', projectPath: '/p/harbor-billing/', ...ask('Bash', { command: 'ls' }, { askedAt: before(1) }) }),
      agent({ id: '4', projectPath: '/p/quiet', status: 'running' }),
    ];
    expect(othersThatAsk(agents, [], ATLAS)).toEqual([
      { path: '/p/harbor-billing', name: 'harbor-billing', count: 2, title: 'Docs Writer asks to change a file' },
    ]);
  });
});

describe('askLines', () => {
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
  it('keeps three lines and says how many are left, and never leaves one alone (9)', () => {
    expect(askLines(lines(3), false)).toEqual({ shown: lines(3), more: 0 });
    expect(askLines(lines(4), false)).toEqual({ shown: lines(4), more: 0 });
    expect(askLines(lines(10), false)).toEqual({ shown: lines(3), more: 7 });
    expect(askLines(lines(10), true)).toEqual({ shown: lines(10), more: 0 });
  });
});

describe('agentSays', () => {
  const says = (o: Partial<AgentStatus>) => agentSays(agent({ currentTask: 'Rate-limits the export route', ...o }), new Date(NOW));

  it('says a sign-in its CLI asks for once, in the CLI\'s words or in its own (15)', () => {
    const signedOut = (msg?: string) => says({ status: 'running', programStatus: { state: 'blocked', kind: 'auth', msg, at: before(1) } });
    expect(signedOut('Signed out: run /login')).toBe('Signed out: run /login');
    expect(signedOut()).toBe('Not signed in: open this agent to sign in');
  });

  it('says why an agent does nothing before what it was asked (10)', () => {
    expect(says({ status: 'stopped', stoppedBy: 'you', stopReason: 'next week' })).toBe('Stopped by you: next week');
    expect(says({ status: 'asleep' })).toBe('Asleep: no turn for 30 minutes');
    expect(says({ status: 'asleep', error: 'No terminal can be opened' })).toBe('Could not wake: No terminal can be opened');
    expect(says({ status: 'idle', waking: { by: 'Orion', via: 'message', since: before(1) } })).toBe('Waking: a message from Orion');
    expect(says({ status: 'error', error: 'Its CLI exited' })).toBe('Its CLI exited');
    expect(says({ status: 'error', error: '' })).toBe('Its last turn failed');
    expect(says({ status: 'idle', pathMissing: true })).toBe(`Its folder is gone: ${ATLAS}`);
    expect(says(ask('Bash', { command: 'npm ci' }))).toBe('Asks to run a command: npm ci');
    expect(says({ status: 'waiting', waitingOn: { kind: 'question', text: 'Keep it?' } })).toBe('Asks: Keep it?');
  });

  it('says what a working agent is on, its own words first, and for how long (11)', () => {
    expect(says({ status: 'running', statusSince: before(6) })).toBe('Rate-limits the export route · 6m');
    expect(says({ status: 'running', statusSince: before(6), checkpoint: { line: '14 tests passed', at: before(2) } })).toBe('14 tests passed · 6m');
    // Written before this turn: it is about another one.
    expect(says({ status: 'running', statusSince: before(6), checkpoint: { line: 'old news', at: before(50) } })).toBe('Rate-limits the export route · 6m');
    expect(says({ status: 'running', statusSince: before(6), currentTask: '' })).toBe('Working · 6m');
    expect(says({ status: 'running', currentTask: undefined })).toBe('Working');
  });

  it('says the last thing done at rest, or that there is none (11)', () => {
    expect(says({ restSince: before(40) })).toBe('Last: Rate-limits the export route, 40m ago');
    expect(says({ restSince: before(0) })).toBe('Last: Rate-limits the export route, just now');
    expect(says({ currentTask: undefined, restSince: before(40) })).toBe('No task yet');
  });

  it('keeps a task of several lines on one', () => {
    expect(says({ status: 'running', currentTask: 'Fix the route\n\nthen test it' })).toBe('Fix the route then test it');
  });
});

describe('homeTeam', () => {
  const orion = agent({ id: 'orion', name: 'Orion', role: 'orchestrator' });
  const main = chat({ id: 'main', number: 1, title: 'Main', runnerId: 'orion', runner: { id: 'orion', name: 'Orion', status: 'idle' } as ChatView['runner'] });
  const team = (agents: AgentStatus[], chats: ChatView[]) => {
    const got = homeTeam({ agents, chats, projectPath: ATLAS, now: NOW });
    return { main: got.main?.id ?? null, lead: got.lead?.id ?? null, rows: got.rows.map(row => row.id) };
  };

  it('talks to the orchestrator through its chat, and lists everybody else (13)', () => {
    const agents = [orion, agent({ id: 'be' }), agent({ id: 'far', projectPath: '/p/other' }), agent({ id: 'nap', status: 'asleep' })];
    expect(team(agents, [main, chat({ id: 'notes' })])).toEqual({ main: 'main', lead: 'orion', rows: ['agent:be', 'chat:notes', 'agent:nap'] });
  });
  it('keeps Main wherever it is filed, a pinned chat, and one put away only while its agent works or asks (13)', () => {
    const runner = agent({ id: 'r', kind: 'chat', status: 'running' });
    const on = { runnerId: 'r', runner: { id: 'r', name: 'r', status: 'running' } as ChatView['runner'] };
    const snoozed = { snoozedUntil: before(-90) };
    expect(team([orion], [{ ...main, pinned: true }, chat({ id: 'notes', pinned: true })])).toEqual({ main: 'main', lead: 'orion', rows: ['chat:notes'] });
    expect(team([orion], [{ ...main, ...snoozed }, chat({ id: 'notes', ...snoozed }), chat({ id: 'old', settledAt: before(5) })])).toEqual({ main: 'main', lead: 'orion', rows: [] });
    expect(team([orion, runner], [main, chat({ id: 'notes', ...snoozed, ...on })]).rows).toEqual(['chat:notes']);
    expect(team([orion, { ...runner, status: 'idle' }], [main, chat({ id: 'notes', ...snoozed, ...on })]).rows).toEqual([]);
  });
  it('lists the orchestrator that has no chat yet, and names nobody in a project of workers (13)', () => {
    expect(team([orion, agent({ id: 'be' })], [])).toEqual({ main: null, lead: 'orion', rows: ['agent:orion', 'agent:be'] });
    expect(team([agent({ id: 'be' })], [])).toEqual({ main: null, lead: null, rows: ['agent:be'] });
  });
});

describe('rowAction', () => {
  const full = 'No terminal can be opened on this machine: 24 of 24 are in use.';
  it.each<[string, Partial<AgentStatus>, string | null]>([
    ['its CLI failed', { status: 'error', error: 'Its CLI exited' }, 'restart'],
    ['no terminal is left', { status: 'error', error: full }, 'resources'],
    ['asleep, no terminal to wake it', { status: 'asleep', error: full }, 'resources'],
    ['asleep', { status: 'asleep' }, null], ['stopped by somebody', { status: 'stopped' }, null],
    ['its folder is gone', { status: 'error', pathMissing: true }, null], ['at work', { status: 'running', error: 'an old one' }, null],
  ])('when %s (14)', (_, o, action) => expect(rowAction(agent(o))).toBe(action));
});

describe('dayWords', () => {
  it('says the day in the window\'s own time', () => expect(dayWords(new Date(2026, 11, 10, 23, 59))).toBe('thursday 10 december'));
});

describe('homeProject', () => {
  const paths = ['/p/a', '/p/b', '/p/c'];
  const agents = [agent({ projectPath: '/p/b', lastActivity: before(1) }), agent({ projectPath: '/p/a', lastActivity: before(50) })];
  it('is the one asked for, then the one last shown, each only while it exists (12)', () => {
    expect(homeProject({ asked: '/p/c/', last: '/p/a', paths, agents })).toBe('/p/c');
    expect(homeProject({ asked: '/p/gone', last: '/p/a', paths, agents })).toBe('/p/a');
    expect(homeProject({ asked: null, last: '/p/gone', paths, agents })).toBe('/p/b');
  });
  it('is the most recently active project with agents, then the first by name, then none (12)', () => {
    expect(homeProject({ asked: null, last: null, paths, agents })).toBe('/p/b');
    expect(homeProject({ asked: null, last: null, paths: ['/p/z', '/p/y'], agents: [] })).toBe('/p/y');
    expect(homeProject({ asked: null, last: null, paths: [], agents: [] })).toBeNull();
  });
});
