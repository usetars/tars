import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';

/**
 * What every workflow of this public repository keeps to: it starts only when somebody asks, it can only read, and the
 * code it borrows is the code that was read.
 *
 * How it fails, written before the rules were applied:
 *  1. A workflow starts by itself: on a push, a pull request, a schedule, another workflow, or `pull_request_target`,
 *     which runs with the repository's own rights on a stranger's pull request.
 *  2. It says nothing of its rights and takes the repository's default, or it asks for one to write, for the whole
 *     file or for one job.
 *  3. An action is named by a tag or a branch, which its owner can move, or by a short hash; or its version is not
 *     said beside its hash, and nobody can tell what it is.
 *  4. The same thing is written another way (`on: push`, `on: [push]`, a quoted or repeated key, `- uses:`, an action
 *     inside braces, a whole job inside braces, a container image), and the check does not see it.
 *  5. A workflow is added, as .yml or .yaml, and nothing reads it; or the folder moves, and an empty list passes.
 *  6. A run is green with a failure in it: `continue-on-error` on a job or a step, or a condition that keeps a job or a
 *     command from running (`if: false`, or a check that runs only after a failure).
 *  7. A run is green having played nothing on a system it was asked for: the condition is turned round, and the job
 *     stands aside for its own system; a condition or a list of machines is written in a form this check cannot read;
 *     the list is empty, cut or turned round; the job is on the other system's machine; its tests are gone, only
 *     listed, or cannot fail; or a choice is added that no job answers.
 *  8. A job that reads what others left is skipped when one of them fails, and GitHub shows a skipped job as passed.
 *     Or a job that reads nobody carries the same `always()`, which hides what it is.
 *  9. A whole job is another file's, pinned or not, and nothing here reads its steps; or it is on a machine that is
 *     none of GitHub's two.
 */

const FOLDER = path.resolve(__dirname, '..', '..', '.github', 'workflows');
const files = fs.readdirSync(FOLDER).filter(file => /\.ya?ml$/.test(file));
const read = (file: string) => fs.readFileSync(path.join(FOLDER, file), 'utf8');

/** The YAML reader electron-builder carries. `on` is a word to it, and a key written twice is refused. */
const { load } = createRequire(require.resolve('app-builder-lib'))('js-yaml') as { load(text: string): unknown };
type Block = Record<string, unknown>;

/** An action by its full hash, with its version beside it: a comment, which the reader drops. */
const PINNED = /^\s+(?:- )?uses: (\w[\w.-]*(?:\/[\w.-]+)+@[0-9a-f]{40}) # v\d+\.\d+\.\d+$/;
/** What can be asked of a workflow that lets one choose. */
const CHOICES = ['both', 'linux', 'windows'];
const OTHER: Record<string, string> = { linux: 'windows', windows: 'linux' };
const MACHINES: Record<string, string> = { 'ubuntu-latest': 'linux', 'windows-latest': 'windows' };
/** The one list of machines that follows what was asked. */
const MACHINES_ASKED = `\${{ fromJSON(inputs.system == 'linux' && '["ubuntu-latest"]' || inputs.system == 'windows' && '["windows-latest"]' || '["ubuntu-latest", "windows-latest"]') }}`;
/** The workflows that are there to play tests, and a command that plays them: alone, so that nothing takes its failure. */
const TESTS = ['ci.yml', 'ci-windows.yml'];
const PLAYS = /^(npm test|npx playwright test|npm run e2e:part)(?!.* --(list|files|check|final|passWithNoTests)\b)( [^|;&\n]*)?$/;
/** A step may run after a failure, and an action may keep what a failure left. */
const STEP_IF = ['${{ !cancelled() }}'];
const ACTION_IF = [...STEP_IF, 'always()', 'failure()'];

/** Every action named anywhere in the file: a step's, or a whole job's. */
function actionsIn(node: unknown): unknown[] {
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => (key === 'uses' ? [value] : actionsIn(value)));
}

/** The jobs a job waits for. */
const before = (job: Block) => [job.needs ?? []].flat() as string[];

/** The system a job answers for: its machine's, or, for one that reads what others left, theirs. */
function systemOf(jobs: Record<string, Block>, job: Block): string | undefined {
  if (before(job).length === 0) return MACHINES[String(job['runs-on'])];
  const theirs = new Set(before(job).map(name => jobs[name] && systemOf(jobs, jobs[name])));
  return theirs.size === 1 ? [...theirs][0] : undefined;
}

/** What one may ask of a workflow, when it lets one choose. */
function choicesOf(file: Block): string[] | undefined {
  return (file.on as Record<string, { inputs?: { system?: { options?: string[] } } } | null> | null)?.workflow_dispatch?.inputs?.system?.options;
}

/**
 * The one condition a job may carry, none for most. It stands aside when the other system alone is asked for, and a job
 * that reads what others left runs whatever became of them. Any other, or none where one is due, is refused.
 */
function conditionOf(jobs: Record<string, Block>, job: Block, choices: string[] | undefined): string | undefined {
  const system = choices && systemOf(jobs, job);
  const says = [...(before(job).length ? ['always()'] : []), ...(system ? [`inputs.system != '${OTHER[system]}'`] : [])];
  return says.length ? `\${{ ${says.join(' && ')} }}` : undefined;
}

/** The systems whose tests no job plays when they are asked for: a job counts only under the one condition it may carry. */
function unplayed(jobs: Record<string, Block>, choices: string[] | undefined): string[] {
  const playing = Object.values(jobs)
    .filter(job => job.if === conditionOf(jobs, job, choices))
    .filter(job => ((job.steps ?? []) as Block[]).some(step => PLAYS.test(String(step.run ?? '').trim())))
    .map(job => systemOf(jobs, job));
  return (choices ? ['linux', 'windows'] : ['windows']).filter(system => !playing.includes(system)).map(system => `no test is played on ${system}`);
}

/** The rules a workflow breaks, in words; none for one that keeps to them. */
function broken(text: string, which: string): string[] {
  let file: Block;
  try {
    file = load(text) as Block;
  } catch (err) {
    return [`cannot be read: ${(err as Error).message}`];
  }
  const wrong: string[] = [];
  const starts = file.on === null || typeof file.on !== 'object' ? file.on : Object.keys(file.on);
  if (!isDeepStrictEqual(starts, ['workflow_dispatch'])) wrong.push(`starts on: ${JSON.stringify(starts)}`);
  if (!isDeepStrictEqual(file.permissions, { contents: 'read' })) wrong.push(`rights: ${JSON.stringify(file.permissions)}`);

  const pinned = text.split(/\r?\n/).map(line => PINNED.exec(line)?.[1]).filter(Boolean);
  const actions = actionsIn(file.jobs);
  if (!isDeepStrictEqual([...actions].sort(), pinned.sort())) wrong.push(`not all pinned: ${actions.join(', ')}`);

  const jobs = (file.jobs ?? {}) as Record<string, Block>;
  if (Object.keys(jobs).length === 0) wrong.push('no job');
  const choices = choicesOf(file);
  if (choices && !isDeepStrictEqual(choices, CHOICES)) wrong.push(`can be asked: ${JSON.stringify(choices)}`);
  if (TESTS.includes(which)) wrong.push(...unplayed(jobs, choices));
  for (const [name, job] of Object.entries(jobs)) {
    if ('permissions' in job) wrong.push(`${name}: rights of its own`);
    if ('uses' in job) wrong.push(`${name}: its steps are in another file`);
    const may = conditionOf(jobs, job, choices);
    if (job.if !== may) wrong.push(`${name}: runs if ${job.if}, not ${may}`);
    const matrix = Object.entries(((job.strategy ?? {}) as { matrix?: Block }).matrix ?? {});
    const machines = matrix.find(([key]) => job['runs-on'] === `\${{ matrix.${key} }}`)?.[0];
    if (!machines && !(String(job['runs-on']) in MACHINES)) wrong.push(`${name}: runs on ${job['runs-on']}`);
    for (const [key, values] of matrix) {
      const some = key === machines ? values === MACHINES_ASKED : Array.isArray(values) && values.length > 0;
      if (key === 'exclude' || !some) wrong.push(`${name}: its ${key} is ${JSON.stringify(values)}`);
    }
    const steps = (job.steps ?? []) as Block[];
    if ([job, ...steps].some(part => 'continue-on-error' in part)) wrong.push(`${name}: a failure is hidden`);
    for (const step of steps) {
      const may = 'uses' in step ? ACTION_IF : STEP_IF;
      if ('if' in step && !may.includes(String(step.if))) wrong.push(`${name}: a step runs only if ${step.if}`);
    }
  }
  return wrong;
}

describe('the workflows', () => {
  it('5. are read, every one of them', () => {
    expect(files).toEqual(expect.arrayContaining(['ci.yml', 'ci-windows.yml']));
  });

  it.each(files)('%s starts when asked, only reads, pins every action and hides no failure', file => {
    expect(broken(read(file), file)).toEqual([]);
  });

  const START = '  workflow_dispatch:';
  const RIGHTS = 'permissions:\n  contents: read';
  const ACTION = /uses: actions\/checkout@[0-9a-f]{40} # v[\d.]+/;
  const JOBS = /^jobs:\n[\s\S]*$/m;
  const RUNS_ON = /\n {4}runs-on:/;
  const INSTALL = '        run: npm ci\n';
  it.each<[string, string | RegExp, string]>([
    ['1. a push', START, `  push:\n    branches: [main]\n${START}`],
    ['1. a pull request', START, `${START}\n  pull_request:`],
    ['1. a pull request with our rights', START, `${START}\n  pull_request_target:`],
    ['1. a schedule', START, `  schedule:\n    - cron: '0 3 * * *'\n${START}`],
    ['1. another workflow', START, `${START}\n  workflow_call:`],
    ['2. rights not said', RIGHTS, ''],
    ['2. a right to write', RIGHTS, 'permissions:\n  contents: write'],
    ['2. one more right', RIGHTS, `${RIGHTS}\n  packages: write`],
    ['2. every right', RIGHTS, 'permissions: write-all'],
    ['2. a job with its own rights', RUNS_ON, '\n    permissions:\n      contents: write\n    runs-on:'],
    ['3. a tag', ACTION, 'uses: actions/checkout@v7'],
    ['3. a branch', ACTION, 'uses: actions/checkout@main'],
    ['3. a short hash', ACTION, 'uses: actions/checkout@3d3c42e # v7.0.1'],
    ['3. a hash with no version', ACTION, `uses: actions/checkout@${'a'.repeat(40)}`],
    ['4. a start on the same line', `on:\n${START}`, 'on: push'],
    ['4. a list of starts', `on:\n${START}`, 'on: [push, workflow_dispatch]'],
    ['4. a quoted key', RIGHTS, `${RIGHTS}\n"on": push`],
    ['4. a second list of starts', RIGHTS, `${RIGHTS}\non:\n  push:`],
    ['4. an action opening a step', /- name: Checkout code\n\s+uses: \S+ # \S+/, '- uses: actions/checkout@v7'],
    ['4. an action inside braces', /- name: Checkout code\n\s+uses: \S+ # \S+/, '- { uses: actions/checkout@v7 }'],
    ['4. a container image', ACTION, 'uses: docker://alpine:3'],
    ['4. a job inside braces, its action by a tag', JOBS, 'jobs: { test: { runs-on: ubuntu-latest, steps: [{ uses: actions/checkout@v7 }] } }\n'],
    ['4. a job inside braces, with its own rights', JOBS, 'jobs: { test: { runs-on: ubuntu-latest, permissions: { contents: write }, steps: [{ run: npm test }] } }\n'],
    ['4. another workflow as a job', JOBS, 'jobs:\n  test:\n    uses: acme/shared/.github/workflows/test.yml@main\n'],
    ['5. no job', JOBS, 'jobs: {}\n'],
    ['6. a job whose failure is hidden', RUNS_ON, '\n    continue-on-error: true\n    runs-on:'],
    ['6. a job whose failure is hidden on one system', RUNS_ON, "\n    continue-on-error: ${{ matrix.os == 'windows-latest' }}\n    runs-on:"],
    ['6. a job inside braces whose failure is hidden', JOBS, 'jobs: { test: { runs-on: ubuntu-latest, continue-on-error: true, steps: [{ run: npm test }] } }\n'],
    ['6. a step whose failure is hidden', INSTALL, `${INSTALL}        continue-on-error: true\n`],
    ['6. a job that never runs', RUNS_ON, '\n    if: false\n    runs-on:'],
    ['6. a step that never runs', INSTALL, `${INSTALL}        if: false\n`],
    ['6. a command that runs only after a failure', INSTALL, `${INSTALL}        if: failure()\n`],
  ])('refuses %s', (_, from, to) => {
    for (const file of files) {
      const changed = read(file).replace(from, to);
      expect(changed, file).not.toBe(read(file));
      expect(broken(changed, file), file).not.toEqual([]);
    }
  });

  const LINUX = "if: ${{ inputs.system != 'windows' }}";
  const WINDOWS = "if: ${{ inputs.system != 'linux' }}";
  const LAST = '\n  last:\n    needs: types\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo read\n';
  const swap = (text: string) => text.replace(/!= '(linux|windows)'/g, (_, system) => `!= '${system === 'linux' ? 'windows' : 'linux'}'`);
  const put = (from: string | RegExp, to: string) => (text: string) => text.replace(from, to);
  it.each<[string, string, (text: string) => string, string]>([
    ['7. the Linux tests, turned round', 'ci.yml', put(LINUX, WINDOWS), 'no test is played on linux'],
    ['7. the Windows tests, turned round', 'ci.yml', put(WINDOWS, LINUX), 'no test is played on windows'],
    ['7. both conditions exchanged, for Linux', 'ci.yml', swap, 'no test is played on linux'],
    ['7. both conditions exchanged, for Windows', 'ci.yml', swap, 'no test is played on windows'],
    ['7. the Linux tests, which no longer stand aside', 'ci.yml', put(`    ${LINUX}\n`, ''), "runs if undefined, not ${{ inputs.system != 'windows' }}"],
    ['7. the Linux tests, only when both are asked', 'ci.yml', put(LINUX, "if: ${{ inputs.system == 'both' }}"), "runs if ${{ inputs.system == 'both' }}"],
    ['7. a condition it cannot read', 'ci.yml', put(LINUX, "if: ${{ always() || inputs.system != 'windows' }}"), 'runs if ${{ always() ||'],
    ['7. a condition on something else', 'ci.yml', put(LINUX, "if: ${{ github.actor != 'somebody' }}"), 'runs if ${{ github.actor'],
    ['7. the type checks, which stand aside', 'ci.yml', put('    runs-on: ${{ matrix.os }}', `    ${WINDOWS}\n    runs-on: \${{ matrix.os }}`), 'types: runs if'],
    ['7. the Linux tests on a Windows machine', 'ci.yml', put('runs-on: ubuntu-latest', 'runs-on: windows-latest'), 'no test is played on linux'],
    ['7. the machines, turned round', 'ci.yml', put("== 'linux' && '[\"ubuntu-latest\"]'", "== 'linux' && '[\"windows-latest\"]'"), 'types: its os is'],
    ['7. no machine at all', 'ci.yml', put(/os: \$\{\{ fromJSON.*/, 'os: []'), 'types: its os is []'],
    ['7. one machine, whatever was asked', 'ci.yml', put(/os: \$\{\{ fromJSON.*/, 'os: [ubuntu-latest]'), 'types: its os is ["ubuntu-latest"]'],
    ['7. a machine left out', 'ci.yml', put(/( {8}os: \$\{\{ fromJSON.*\n)/, '$1        exclude:\n          - os: ubuntu-latest\n'), 'types: its exclude is'],
    ['7. tests that are gone', 'ci.yml', put(/npm test(?= --|\n)/, 'echo tests'), 'no test is played on linux'],
    ['7. tests that cannot fail', 'ci.yml', put(/(run: npm test -- .*)\n/, '$1 || true\n'), 'no test is played on windows'],
    ['7. tests that may be none', 'ci.yml', put(/(run: npm test -- .*)\n/, '$1 --passWithNoTests\n'), 'no test is played on windows'],
    ['7. a system no job answers for', 'ci.yml', put('options: [both, linux, windows]', 'options: [both, linux, windows, macos]'), 'can be asked: ["both","linux","windows","macos"]'],
    ['7. the app itself, driven by nothing', 'ci-windows.yml', put(/run: (npx playwright test|npm run e2e:part .*)/, 'run: echo tests'), 'no test is played on windows'],
    ['7. the app itself, its tests only listed', 'ci-windows.yml', put(/run: (npx playwright test|npm run e2e:part .*)/, 'run: npx playwright test --list'), 'no test is played on windows'],
    ['7. a system named where none can be asked', 'ci-windows.yml', put(RUNS_ON, `\n    ${LINUX}\n    runs-on:`), 'runs if'],
    ['8. a last job skipped after a failure', 'ci.yml', put(/\s*$/, LAST), 'last: runs if undefined, not ${{ always() }}'],
    ['8. `always()` on a job that reads nobody', 'ci.yml', put(LINUX, "if: ${{ always() && inputs.system != 'windows' }}"), "runs if ${{ always() && inputs.system != 'windows' }}, not"],
    ['9. a pinned workflow as a job', 'ci.yml', put(/\s*$/, `\n  shared:\n    uses: acme/shared/.github/workflows/test.yml@${'a'.repeat(40)} # v1.0.0\n`), 'shared: its steps are in another file'],
    ['9. a machine of one\'s own', 'ci.yml', put(RUNS_ON, '\n    runs-on: self-hosted\n    was:'), 'runs on self-hosted'],
  ])('refuses %s, and says it', (_, file, damage, said) => {
    const changed = damage(read(file));
    expect(changed).not.toBe(read(file));
    expect(broken(changed, file).join('\n')).toContain(said);
  });

  it('8. a last job that runs whatever happened is no fault', () => {
    const last = LAST.replace('    needs:', '    if: ${{ always() }}\n    needs:');
    expect(broken(read('ci.yml').replace(/\s*$/, last), 'ci.yml')).toEqual([]);
  });
});
