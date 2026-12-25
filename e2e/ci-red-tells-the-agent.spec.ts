import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A check that turns red on a pull request is told once, to the agent that wrote it (electron/services/ci-watch.ts).
 * The real app, three stand-in agents of one project (its orchestrator, the one on the pull request's branch, another
 * on a branch of its own) and the orchestrator of a second project, which stays off and holds a copy of the same
 * repository and one of its own; each logs what is typed into it. A stand-in gh (DOROTHY_E2E_GH) answers from a file
 * this spec writes: nothing reaches GitHub. The CI is read every 500 ms (DOROTHY_CI_EVERY_MS). The repositories, the
 * pull request and the commits are made up.
 *
 * Asserted:
 * 1. with every project off, as by default, gh is not asked; the first one on from the window, a green tells nobody;
 * 2. the red is told to the agent on the branch, with the check, the commit and the log, and to nobody else;
 * 3. not again at the next reads, nor once Tars was closed and opened again, the switch still on;
 * 4. a later commit whose checks were cancelled tells nobody, though GitHub calls the whole of them a FAILURE;
 * 5. main's red is told to the orchestrator, once;
 * 6. turned off, gh is asked no more; on again, the red of the pause is told to nobody, and a new one is;
 * 7. gh is asked one read-only query a read, which never names the repository of the project that is off, whose
 *    orchestrator is told nothing;
 * 8. a draft's red tells nobody, nor does it once the pull request is just marked ready; ten minutes after, no run
 *    having started again, it is told once, as a red of the draft. The stand-in gh gives the hour, nothing waits.
 *
 * Red on six mutants of ci-watch.ts: without `state.told[key] = now` after a note is typed (3: told again and again);
 * with 'CANCELLED' in RED, which is what reading the state of the whole gives (4: told of a cancellation); without
 * `forget` when the switch changes (6: told the red of the pause); with every project taken as on once one is
 * (7: the other's repository is read); with a draft that is told, or its red told as soon as it is ready (8).
 *
 * And a scheduled run of the default branch (electron/services/ci-nights.ts), in an app of its own whose alert has been
 * on for three days: a green night tells nobody, a red one tells the orchestrator once, across a restart of Tars; the
 * next green ends the outage, and none for 31 hours is told once. Red without `night.told = ` in ci-watch.ts (told again
 * and again), and with the margin at 100 days (never told missing).
 *
 * Skipped on Windows: the stand-in gh is a script, which execFile cannot run there, and the stand-in agents start
 * through ConPTY. ci-watch.test.ts holds the rules on every platform. The artefact: values.json (the notes typed, what
 * gh was asked), gh-calls.jsonl.
 */

test.skip(process.platform === 'win32', 'the stand-in gh is a script, which execFile cannot run there; ci-watch.test.ts holds the rules on every platform');

const REPO = 'e2e-owner/e2e-harbor';
/** The second project's own, which stays off. */
const OFF_REPO = 'e2e-owner/e2e-pier';
const GREEN = '1'.repeat(40);
const RED = '2'.repeat(40);
const CANCELLED = '3'.repeat(40);
const MAIN = '4'.repeat(40);
const MAIN_RED = '5'.repeat(40);
const PAUSED = '6'.repeat(40);
const AFTER = '7'.repeat(40);
const MENDED = '8'.repeat(40);
const DRAFTED = '9'.repeat(40);
const LOG = `https://github.com/${REPO}/actions/runs/100/job/200`;
const AGENTS = { lead: 'aaaa1111-0000-4000-8000-0000000000c1', author: 'bbbb2222-0000-4000-8000-0000000000c1', other: 'cccc3333-0000-4000-8000-0000000000c1', off: 'dddd4444-0000-4000-8000-0000000000c1' };

type Api = { electronAPI: {
  agent: { start(p: { id: string; prompt: string }): Promise<unknown> };
  redCiAlerts: { get(): Promise<{ projects: string[] }>; set(project: string, on: boolean): Promise<{ success: boolean; projects: string[] }> };
} };

/** A claude that registers its session, logs what is typed into it, and says a turn began and ended (memory-guard.spec.ts). */
const standInAgent = (logs: string) => [
  "const fs = require('fs');",
  "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
  "const session = require('crypto').randomUUID();",
  `const log = require('path').join(${JSON.stringify(logs)}, process.env.CLAUDE_AGENT_ID + '.jsonl');`,
  "const post = body => fetch(process.env.CLAUDE_MGR_API_URL + '/api/hooks/status', {",
  "  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
  "  body: JSON.stringify({ agent_id: process.env.CLAUDE_AGENT_ID, session_id: session, ...body }),",
  "}).catch(() => {});",
  'let pasting = false;',
  "process.stdin.on('data', b => {",
  "  fs.appendFileSync(log, JSON.stringify(b.toString('utf8')) + '\\n');",
  '  let enter = false;',
  "  for (const piece of b.toString('utf8').split(/(\\x1b\\[20[01]~)/)) {",
  "    if (piece === '\\x1b[200~') pasting = true;",
  "    else if (piece === '\\x1b[201~') pasting = false;",
  '    else if (!pasting && /[\\r\\n]/.test(piece)) enter = true;',
  '  }',
  '  if (!enter) return;',
  "  void post({ hook: 'UserPromptSubmit', event: 'UserPromptSubmit', status: 'running' }).then(() => setTimeout(() => void post({ hook: 'Stop', status: 'idle' }), 300));",
  '});',
  "void post({ status: 'idle', source: 'startup' }).then(() => fs.appendFileSync(log + '.ready', 'ready\\n'));",
  "process.stdout.write('stand-in ready\\r\\n');",
  'process.stdin.resume();', '',
].join('\n');

test('a red check on a pull request is told once to the agent that wrote it, across a restart of Tars, and a cancelled one to nobody', async () => {
  test.setTimeout(6 * 60_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-ci-red-')));
  const project = path.join(home, 'projects', 'harbor');
  const offProject = path.join(home, 'projects', 'pier');
  const dir = path.join(home, '.tars');
  const logs = path.join(home, 'typed');
  for (const d of [project, path.join(offProject, 'copy'), dir, logs]) fs.mkdirSync(d, { recursive: true });
  const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, HOME: home, GIT_AUTHOR_NAME: 'e2e', GIT_AUTHOR_EMAIL: 'e2e@example.invalid', GIT_COMMITTER_NAME: 'e2e', GIT_COMMITTER_EMAIL: 'e2e@example.invalid' } });
  const git = (...args: string[]) => gitIn(project, ...args);
  for (const [folder, repo] of [[offProject, OFF_REPO], [path.join(offProject, 'copy'), REPO]]) {
    gitIn(folder, 'init', '-q', '-b', 'main');
    gitIn(folder, 'remote', 'add', 'origin', `https://github.com/${repo}.git`);
  }
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('remote', 'add', 'origin', `https://github.com/${REPO}.git`);
  const folderOf = { author: path.join(project, '.worktrees', 'quay'), other: path.join(project, '.worktrees', 'dock') };
  git('worktree', 'add', '-q', '-b', 'feat/quay', folderOf.author);
  git('worktree', 'add', '-q', '-b', 'feat/dock', folderOf.other);

  // What GitHub says now, in the shape of the one query. The state of the whole is given too, as GitHub words it: a
  // cancelled check makes it a FAILURE. Tars does not ask for it.
  const says = path.join(home, 'github.json');
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const commit = (oid: string, conclusion: string) => ({ oid, message: 'a change', statusCheckRollup: {
    state: conclusion === 'SUCCESS' ? 'SUCCESS' : 'FAILURE',
    contexts: { nodes: [{ __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion, detailsUrl: LOG,
      startedAt: ago(60), checkSuite: { workflowRun: { createdAt: ago(60), workflow: { id: 'W_ci' } } } }] },
  } });
  /** `draft`: it is one. `readyFor`: how many minutes ago it was marked ready, its run having begun an hour ago. */
  const github = (pull: [string, string], main: Array<[string, string]>, { draft = false, readyFor }: { draft?: boolean; readyFor?: number } = {}) => fs.writeFileSync(says, JSON.stringify({ data: { viewer: { login: 'e2e-owner' }, r0: {
    nameWithOwner: REPO, viewerPermission: 'ADMIN',
    defaultBranchRef: { name: 'main', target: { history: { nodes: main.map(c => commit(...c)) } } },
    pullRequests: { nodes: [{ number: 42, state: 'OPEN', isDraft: draft, isCrossRepository: false, headRefName: 'feat/quay', author: { login: 'e2e-owner' },
      timelineItems: { nodes: readyFor === undefined ? [] : [{ createdAt: ago(readyFor) }] },
      commits: { nodes: [{ commit: commit(...pull) }] } }] },
  } } }));
  github([GREEN, 'SUCCESS'], [[MAIN, 'SUCCESS']]);
  const ghLog = test.info().outputPath('gh-calls.jsonl');
  fs.mkdirSync(path.dirname(ghLog), { recursive: true });
  const gh = writeNodeCli(path.join(home, 'gh-stand-in.cjs'), [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n');`,
    "if (args[0] !== 'api' || args[1] !== 'graphql') { process.stderr.write('stand-in gh: not something this spec answers'); process.exit(1); }",
    `process.stdout.write(fs.readFileSync(${JSON.stringify(says)}, 'utf8'));`, '',
  ].join('\n'));
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
  const reads = () => lines(ghLog).map(l => JSON.parse(l) as string[]).filter(a => a[0] === 'api');

  const cli = writeNodeCli(path.join(home, 'cli-agent.cjs'), standInAgent(logs));
  const agent = (id: string, name: string, extra: Record<string, unknown>) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', projectPath: project, skills: [], cliPath: cli,
    createdAt: '2026-12-25T08:00:00.000Z', lastActivity: '2026-12-25T08:00:00.000Z', ...extra,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent(AGENTS.lead, 'Harbor Lead', { role: 'orchestrator' }),
    agent(AGENTS.author, 'Quay', { role: 'worker', worktreePath: folderOf.author, branchName: 'feat/quay' }),
    agent(AGENTS.other, 'Dock', { role: 'worker', worktreePath: folderOf.other, branchName: 'feat/dock' }),
    agent(AGENTS.off, 'Pier Lead', { role: 'orchestrator', projectPath: offProject }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project, offProject]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const notes = (who: keyof typeof AGENTS) => lines(path.join(logs, `${AGENTS[who]}.jsonl`)).map(l => JSON.parse(l) as string)
    .join('').split('Message from Tars').slice(1).filter(n => n.includes(REPO));
  const all = () => ({ lead: notes('lead').length, author: notes('author').length, other: notes('other').length, off: notes('off').length });
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  /** Six more reads of the CI: a note that is owed is typed by then, the agents being at rest. */
  const sixReads = async () => {
    const from = reads().length;
    await expect.poll(() => reads().length, { timeout: 60_000, message: 'the CI read six more times' }).toBeGreaterThanOrEqual(from + 6);
  };

  const launch = () => launchSandboxed(electron, home, { env: {
    NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31610), DOROTHY_E2E: '1', DOROTHY_CI_EVERY_MS: '500', DOROTHY_E2E_GH: gh,
  } }) as Promise<ElectronApplication>;
  const open = async (app: ElectronApplication): Promise<Page> => {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    return page;
  };
  const startAll = async (page: Page, times: number) => {
    for (const id of Object.values(AGENTS)) await page.evaluate(i => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id);
    for (const id of Object.values(AGENTS)) {
      await expect.poll(() => lines(path.join(logs, `${id}.jsonl.ready`)).length, { timeout: 60_000, message: `${id} at rest` }).toBe(times);
    }
  };

  const turn = (page: Page, on: boolean) => page.evaluate(p => (window as unknown as Api).electronAPI.redCiAlerts.set(p.project, p.on), { project, on });

  let app = await launch();
  try {
    let page = await open(app);
    await startAll(page, 1);
    // 1. Off: gh is not asked. On: a green tells nobody.
    expect(await page.evaluate(() => (window as unknown as Api).electronAPI.redCiAlerts.get())).toEqual({ projects: [] });
    await page.waitForTimeout(2_000);
    keep({ readsWhileOff: reads().length });
    expect(reads()).toHaveLength(0);
    expect(await turn(page, true)).toEqual({ success: true, projects: [project] });
    await sixReads();
    keep({ afterGreen: all() });
    expect(all()).toEqual({ lead: 0, author: 0, other: 0, off: 0 });

    // 2. The red, to the agent on the branch and to nobody else.
    github([RED, 'FAILURE'], [[MAIN, 'SUCCESS']]);
    await expect.poll(() => notes('author')[0] ?? '', { timeout: 60_000, message: 'the red told to its author' }).toContain('Do not merge anything');
    keep({ note: notes('author')[0] });
    for (const part of [REPO, '#42', '"unit"', RED, LOG]) expect(notes('author')[0]).toContain(part);
    // 3. Not again, nor after a restart.
    await sixReads();
    keep({ afterRed: all() });
    expect(all()).toEqual({ lead: 0, author: 1, other: 0, off: 0 });
    await app.close();
    app = await launch();
    page = await open(app);
    await startAll(page, 2);
    expect(await page.evaluate(() => (window as unknown as Api).electronAPI.redCiAlerts.get())).toEqual({ projects: [project] });
    await sixReads();
    keep({ afterRestart: all() });
    expect(all()).toEqual({ lead: 0, author: 1, other: 0, off: 0 });

    // 4. A later commit, its checks cancelled.
    github([CANCELLED, 'CANCELLED'], [[MAIN, 'SUCCESS']]);
    await sixReads();
    keep({ afterCancelled: all() });
    expect(all()).toEqual({ lead: 0, author: 1, other: 0, off: 0 });

    // 5. main's red, to the orchestrator.
    github([CANCELLED, 'CANCELLED'], [[MAIN_RED, 'FAILURE'], [MAIN, 'SUCCESS']]);
    await expect.poll(() => notes('lead')[0] ?? '', { timeout: 60_000, message: "main's red told to the orchestrator" }).toContain(MAIN_RED);
    await sixReads();
    keep({ afterMain: all(), mainNote: notes('lead')[0] });
    expect(all()).toEqual({ lead: 1, author: 1, other: 0, off: 0 });

    // 6. A pause: a read already asked for may end, then none; its red is told to nobody, the next one is.
    expect(await turn(page, false)).toEqual({ success: true, projects: [] });
    await page.waitForTimeout(1_500);
    github([PAUSED, 'FAILURE'], [[MAIN_RED, 'FAILURE'], [MAIN, 'SUCCESS']]);
    const paused = reads().length;
    await page.waitForTimeout(2_000);
    keep({ readsWhilePaused: reads().length - paused });
    expect(reads()).toHaveLength(paused);
    expect(await turn(page, true)).toEqual({ success: true, projects: [project] });
    await sixReads();
    keep({ afterPause: all() });
    expect(all()).toEqual({ lead: 1, author: 1, other: 0, off: 0 });
    github([AFTER, 'FAILURE'], [[MAIN_RED, 'FAILURE'], [MAIN, 'SUCCESS']]);
    await expect.poll(() => notes('author')[1] ?? '', { timeout: 60_000, message: 'the red after the pause told to its author' }).toContain(AFTER);

    // 8. A green, which ends the row of reds; then a draft's red, ready just now, and ready for eleven minutes.
    const quiet = async (step: string) => {
      await sixReads();
      keep({ [step]: all() });
      expect(all(), step).toEqual({ lead: 1, author: 2, other: 0, off: 0 });
    };
    const mainNow: Array<[string, string]> = [[MAIN_RED, 'FAILURE'], [MAIN, 'SUCCESS']];
    github([MENDED, 'SUCCESS'], mainNow);
    await quiet('afterMended');
    github([DRAFTED, 'FAILURE'], mainNow, { draft: true });
    await quiet('aDraftsRed');
    github([DRAFTED, 'FAILURE'], mainNow, { readyFor: 0 });
    await quiet('justReady');
    github([DRAFTED, 'FAILURE'], mainNow, { readyFor: 11 });
    await expect.poll(() => notes('author')[2] ?? '', { timeout: 60_000, message: 'the red of the draft told once it has been ready ten minutes' }).toContain(DRAFTED);
    await sixReads();
    keep({ draftNote: notes('author')[2] });
    expect(notes('author')[2]).toContain('dates from when the pull request was a draft');

    // 7. One read-only query each time, and nothing of the project that is off.
    keep({ asked: reads()[0], reads: reads().length });
    for (const args of reads()) {
      expect(args.slice(0, 3)).toEqual(['api', 'graphql', '-f']);
      expect(args).toHaveLength(4);
      expect(args[3]).toMatch(/^query=query \{/);
      expect(args[3]).toContain('e2e-harbor');
      expect(args[3]).not.toContain('e2e-pier');
    }
    keep({ atTheEnd: all() });
    expect(all()).toEqual({ lead: 1, author: 3, other: 0, off: 0 });
  } finally {
    recordValues(values);
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});

test('a red night and a night that does not come are told once each to the orchestrator, across a restart of Tars', async () => {
  test.setTimeout(6 * 60_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-ci-night-')));
  const project = path.join(home, 'projects', 'harbor');
  const logs = path.join(home, 'typed');
  const own = path.join(home, '.tars-private');
  for (const d of [project, logs, own, path.join(home, '.tars')]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project });
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${REPO}.git`], { cwd: project });
  const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

  // The alert has been on for three days, and this repository read since.
  const WORKFLOW = '.github/workflows/ci.yml';
  fs.writeFileSync(path.join(own, 'owner-switches.json'), JSON.stringify({ tellsAgentsOfRedCi: [project] }));
  fs.writeFileSync(path.join(own, 'ci-watch.json'), JSON.stringify({ repos: { [REPO]: [project] }, told: {}, rows: {}, nights: { [REPO]: { [WORKFLOW]: { since: Date.now() - 72 * 3_600_000 } } } }));

  // What GitHub says: the nights that ended, the last first. Everything else is asked and stays the same.
  const says = path.join(home, 'nights.json');
  const nights = (...runs: Array<{ id: number; conclusion: string; endedHoursAgo: number }>) => fs.writeFileSync(says, JSON.stringify({ workflow_runs:
    runs.map(r => ({ id: r.id, status: 'completed', conclusion: r.conclusion, updated_at: ago(r.endedHoursAgo), head_sha: MAIN })) }));
  nights({ id: 501, conclusion: 'success', endedHoursAgo: 2 });
  const repository = { nameWithOwner: REPO, viewerPermission: 'ADMIN', defaultBranchRef: { name: 'main', target: { history: { nodes: [] } } }, pullRequests: { nodes: [] } };
  const file = { name: 'ci.yml', object: { text: "on:\n  schedule:\n    - cron: '17 1 * * *'\n" } };
  const ghLog = test.info().outputPath('gh-night-calls.jsonl');
  fs.mkdirSync(path.dirname(ghLog), { recursive: true });
  const gh = writeNodeCli(path.join(home, 'gh-stand-in.cjs'), [
    "const fs = require('fs');",
    'const args = process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(args) + '\\n');`,
    'const say = answer => { process.stdout.write(typeof answer === "string" ? answer : JSON.stringify(answer)); process.exit(0); };',
    `if (args[1] === 'graphql' && args[3].includes('.github/workflows')) say(${JSON.stringify({ data: { repository: { object: { entries: [file] } } } })});`,
    `if (args[1] === 'graphql') say(${JSON.stringify({ data: { viewer: { login: 'e2e-owner' }, r0: repository } })});`,
    "if (args[1].endsWith('/actions/permissions')) say({ enabled: true });",
    `if (args[1].includes('/actions/workflows?')) say(${JSON.stringify({ workflows: [{ id: 7, path: WORKFLOW, name: 'ci', state: 'active' }] })});`,
    `if (args[1].includes('/actions/workflows/7/runs?')) say(fs.readFileSync(${JSON.stringify(says)}, 'utf8'));`,
    "process.stderr.write('stand-in gh: not something this spec answers'); process.exit(1);", '',
  ].join('\n'));
  const lines = (of: string) => (fs.existsSync(of) ? fs.readFileSync(of, 'utf8').trim().split('\n').filter(Boolean) : []);
  const nightReads = () => lines(ghLog).filter(l => l.includes('/runs?')).length;

  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify([{
    id: AGENTS.lead, name: 'Harbor Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', projectPath: project, skills: [],
    cliPath: writeNodeCli(path.join(home, 'cli-agent.cjs'), standInAgent(logs)), createdAt: '2026-12-25T08:00:00.000Z', lastActivity: '2026-12-25T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(home, '.tars', 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const notes = () => lines(path.join(logs, `${AGENTS.lead}.jsonl`)).map(l => JSON.parse(l) as string).join('').split('Message from Tars').slice(1).filter(n => n.includes(REPO));
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  /** Three more reads of the nights: a note that is owed is typed by then, the second look included. */
  const quiet = async (step: string, expected: number) => {
    const from = nightReads();
    await expect.poll(nightReads, { timeout: 60_000, message: `${step}: the nights read three more times` }).toBeGreaterThanOrEqual(from + 3);
    keep({ [step]: notes().length });
    expect(notes(), step).toHaveLength(expected);
  };

  const open = async (times: number): Promise<ElectronApplication> => {
    const app = await launchSandboxed(electron, home, { env: {
      NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31610), DOROTHY_E2E: '1', DOROTHY_CI_EVERY_MS: '200', DOROTHY_E2E_GH: gh,
    } }) as ElectronApplication;
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    await page.evaluate(id => (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }), AGENTS.lead);
    await expect.poll(() => lines(path.join(logs, `${AGENTS.lead}.jsonl.ready`)).length, { timeout: 60_000, message: 'the orchestrator at rest' }).toBe(times);
    return app;
  };

  let app = await open(1);
  try {
    await quiet('greenNight', 0);
    nights({ id: 502, conclusion: 'failure', endedHoursAgo: 1 }, { id: 501, conclusion: 'success', endedHoursAgo: 25 });
    await expect.poll(() => notes()[0] ?? '', { timeout: 60_000, message: 'the red night told' }).toContain('/actions/runs/502');
    keep({ redNote: notes()[0] });
    await quiet('redNight', 1);
    await app.close();
    app = await open(2);
    await quiet('afterRestart', 1);
    // The next night was green, and none has ended since.
    nights({ id: 503, conclusion: 'success', endedHoursAgo: 31 }, { id: 502, conclusion: 'failure', endedHoursAgo: 55 });
    await expect.poll(() => notes()[1] ?? '', { timeout: 60_000, message: 'the missing night told' }).toContain('/actions/runs/503');
    keep({ missingNote: notes()[1] });
    expect(notes()[1]).toContain('No scheduled run');
    await quiet('missingNight', 2);
  } finally {
    recordValues(values);
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});
