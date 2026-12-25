import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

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
 *     inside braces, a container image), and the check does not see it. A form it does not know is refused.
 *  5. A workflow is added, as .yml or .yaml, and nothing reads it; or the folder moves, and an empty list passes.
 */

const FOLDER = path.resolve(__dirname, '..', '..', '.github', 'workflows');
const files = fs.readdirSync(FOLDER).filter(file => /\.ya?ml$/.test(file));
const read = (file: string) => fs.readFileSync(path.join(FOLDER, file), 'utf8');

const TOP_LEVEL = ['name', 'run-name', 'on', 'permissions', 'concurrency', 'env', 'defaults', 'jobs'];
const PINNED = /^\s+(- )?uses: \w[\w.-]*(\/[\w.-]+)+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/;

/** The rules a workflow breaks, in words; none for one that keeps to them. */
function broken(text: string): string[] {
  const wrong: string[] = [];
  const blocks = new Map<string, string[]>();
  let block: string[] = [];
  for (const line of text.split(/\r?\n/).filter(l => !/^\s*(#|$)/.test(l))) {
    if (/^\s/.test(line)) {
      block.push(line);
      if (/\bpermissions['"]?\s*:/.test(line)) wrong.push(`rights of its own: ${line.trim()}`);
      if (/\buses['"]?\s*:/.test(line) && !PINNED.test(line)) wrong.push(`not pinned: ${line.trim()}`);
      continue;
    }
    const [, key, value] = /^([a-z-]+):(.*)$/.exec(line) ?? [];
    if (!key || !TOP_LEVEL.includes(key) || blocks.has(key)) wrong.push(`not a form this check reads: ${line}`);
    block = value?.trim() ? [value.trim()] : [];
    blocks.set(key, block);
  }
  const starts = (blocks.get('on') ?? []).filter(line => !/^ {3}/.test(line));
  if (starts.join('\n') !== '  workflow_dispatch:') wrong.push(`starts on: ${starts.join(', ') || 'nothing'}`);
  const rights = (blocks.get('permissions') ?? []).join('\n');
  if (rights !== '  contents: read') wrong.push(`rights: ${rights || 'not said'}`);
  return wrong;
}

describe('the workflows', () => {
  it('5. are read, every one of them', () => {
    expect(files).toEqual(expect.arrayContaining(['ci.yml', 'ci-windows.yml']));
  });

  it.each(files)('%s starts when asked, only reads, and pins every action', file => {
    expect(broken(read(file))).toEqual([]);
  });

  const START = '  workflow_dispatch:';
  const RIGHTS = 'permissions:\n  contents: read';
  const ACTION = /uses: actions\/checkout@[0-9a-f]{40} # v[\d.]+/;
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
    ['2. a job with its own rights', /\n {4}runs-on:/, '\n    permissions:\n      contents: write\n    runs-on:'],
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
  ])('refuses %s', (_, from, to) => {
    for (const file of files) {
      const changed = read(file).replace(from, to);
      expect(changed, file).not.toBe(read(file));
      expect(broken(changed), file).not.toEqual([]);
    }
  });
});
