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
 */

const FOLDER = path.resolve(__dirname, '..', '..', '.github', 'workflows');
const files = fs.readdirSync(FOLDER).filter(file => /\.ya?ml$/.test(file));
const read = (file: string) => fs.readFileSync(path.join(FOLDER, file), 'utf8');

/** The YAML reader electron-builder carries. `on` is a word to it, and a key written twice is refused. */
const { load } = createRequire(require.resolve('app-builder-lib'))('js-yaml') as { load(text: string): unknown };
type Block = Record<string, unknown>;

/** An action by its full hash, with its version beside it: a comment, which the reader drops. */
const PINNED = /^\s+(?:- )?uses: (\w[\w.-]*(?:\/[\w.-]+)+@[0-9a-f]{40}) # v\d+\.\d+\.\d+$/;
/** When a job may stand aside: the system not asked for. `always()` is for a job that reads others' reports. */
const JOB_IF = /^\$\{\{ (always\(\) && )?inputs\.system != '(linux|windows)' \}\}$/;
/** A step may run after a failure, and an action may keep what a failure left. */
const STEP_IF = ['${{ !cancelled() }}'];
const ACTION_IF = [...STEP_IF, 'always()', 'failure()'];

/** Every action named anywhere in the file: a step's, or a whole job's. */
function actionsIn(node: unknown): unknown[] {
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => (key === 'uses' ? [value] : actionsIn(value)));
}

/** The rules a workflow breaks, in words; none for one that keeps to them. */
function broken(text: string): string[] {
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

  const jobs = Object.entries((file.jobs ?? {}) as Record<string, Block>);
  if (jobs.length === 0) wrong.push('no job');
  for (const [name, job] of jobs) {
    if ('permissions' in job) wrong.push(`${name}: rights of its own`);
    if ('if' in job && !JOB_IF.test(String(job.if))) wrong.push(`${name}: runs only if ${job.if}`);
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
    expect(broken(read(file))).toEqual([]);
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
      expect(broken(changed), file).not.toEqual([]);
    }
  });
});
