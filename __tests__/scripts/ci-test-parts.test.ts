import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * .github/workflows/ci.yml, asked for one system or for both: the unit tests of each system asked run in parts and are
 * read by its last job, and the last job of a system nobody asked for is skipped. Never red for reports nobody made,
 * and never green having read nothing.
 *
 * How it fails, written before the conditions (2026-12-25):
 *  1. The parts of a system nobody asked for run, or those of a system asked for do not.
 *  2. The last job of a system nobody asked for runs: it finds no report, and is red for nothing.
 *  3. The last job of a system asked for is skipped when a part failed, was cancelled or was skipped. GitHub shows a
 *     skipped job as passed, so the red is hidden.
 *  4. A last job runs and is green having checked nothing: its check has a condition of its own, may fail without
 *     failing the job, waits for no part, or reads the other system's reports or another number of parts.
 *  5. A run asked for one system does not say so where runs are listed, and passes for a run of both.
 *  6. A red is shown as green: a job says `continue-on-error`.
 *  7. A condition is written in a form this check does not read, or a system is added that it does not know, and it
 *     passes without having been judged.
 *  8. A part that left no report says so in a warning nobody reads, and the red comes only from the job after it.
 * The check's own answer to an empty folder is in check-test-parts.test.ts (2).
 */

const CI = fs.readFileSync(path.resolve(__dirname, '..', '..', '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');

const SYSTEMS = { linux: { parts: 'test-parts', last: 'test' }, windows: { parts: 'test-windows-parts', last: 'test-windows' } };
/** What can be asked, and the systems it asks for. */
const ASKED: Record<string, string[]> = { both: ['linux', 'windows'], linux: ['linux'], windows: ['windows'] };
const ENDS = ['success', 'failure', 'cancelled', 'skipped'];

/** One job of the workflow, its comments left out; empty when there is none of that name. */
function jobOf(text: string, name: string): string {
  const lines = text.slice(text.indexOf('\njobs:\n')).split('\n').filter(line => !/^\s*#/.test(line));
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) return '';
  const end = lines.findIndex((line, at) => at > start && /^ {0,2}\S/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

/** Whether GitHub starts a job: what was asked, and how the jobs it needs ended. Without always(), only after a success. */
function starts(job: string, asked: string, before: string): boolean {
  const written = /^ {4}if: (.*)$/m.exec(job)?.[1] ?? '';
  let whatever = false;
  let wanted = true;
  for (const word of written.replace(/^\$\{\{|\}\}$/g, '').split('&&').map(w => w.trim()).filter(Boolean)) {
    if (word === 'always()') { whatever = true; continue; }
    const [, sign, system] = /^inputs\.system (==|!=) '(both|linux|windows)'$/.exec(word) ?? [];
    if (!sign) throw new Error(`a condition this check does not read: ${written}`);
    wanted = wanted && (sign === '==') === (asked === system);
  }
  return wanted && (whatever || before === 'success');
}

/** What is wrong with the workflow, in words; nothing when it keeps to the rules above. */
function wrong(text: string): string[] {
  const found: string[] = [];
  const choices = /^ {8}options: \[(.*)\]$/m.exec(text)?.[1] ?? '';
  if (choices !== Object.keys(ASKED).join(', ')) found.push(`what can be asked: ${choices || 'nothing'}`);
  if (!/^run-name: .*\$\{\{ inputs\.system \}\}/m.test(text)) found.push('a run does not say which system was asked');
  for (const line of text.split('\n')) if (/^[^#]*\bcontinue-on-error\b/.test(line)) found.push(`a red shown as green: ${line.trim()}`);

  for (const [system, names] of Object.entries(SYSTEMS)) {
    const parts = jobOf(text, names.parts);
    const last = jobOf(text, names.last);
    if (!parts || !last) { found.push(`${system}: a job is missing`); continue; }
    for (const [asked, systems] of Object.entries(ASKED)) {
      const due = systems.includes(system);
      try {
        if (starts(parts, asked, 'success') !== due) found.push(`${asked} asked: the ${system} parts ${due ? 'do not run' : 'run'}`);
        for (const before of ENDS) {
          if (starts(last, asked, before) !== due) found.push(`${asked} asked, parts ended ${before}: the last ${system} job ${due ? 'does not run' : 'runs'}`);
        }
      } catch (error) { found.push(String(error)); }
    }
    const count = /^ {8}part: \[(.*)\]$/m.exec(parts)?.[1].split(',').length;
    if (!parts.includes('\n          if-no-files-found: error\n')) found.push(`${system}: a part with no report is not red`);
    const steps = last.slice(last.indexOf('\n    steps:'));
    const runs = steps.split('\n').filter(line => /^\s*(- )?run:/.test(line)).map(line => line.trim());
    if (runs.join('\n') !== `run: node scripts/check-test-parts.mjs reports ${system} ${count}`) found.push(`${system}: the last job runs ${runs.join(', ') || 'nothing'}`);
    if (/^\s*(- )?if:/m.test(steps)) found.push(`${system}: a step of the last job has a condition of its own`);
    if (!last.includes(`\n    needs: ${names.parts}\n`)) found.push(`${system}: the last job does not wait for the parts`);
    if (!last.includes(`\n          pattern: vitest-${system}-*\n`)) found.push(`${system}: the last job takes other reports`);
  }
  return found;
}

describe('the unit tests in parts, asked for one system or for both', () => {
  it('read every system asked for, and leave the other out', () => {
    expect(wrong(CI)).toEqual([]);
  });

  const LAST_LINUX = "if: ${{ always() && inputs.system != 'windows' }}";
  const LAST_WINDOWS = "if: ${{ always() && inputs.system != 'linux' }}";
  const PARTS_LINUX = "\n    if: ${{ inputs.system != 'windows' }}\n";
  const CHECK_LINUX = 'run: node scripts/check-test-parts.mjs reports linux 4';
  it.each<[string, string | RegExp, string, string]>([
    ['1. the Linux parts, whatever was asked', PARTS_LINUX, '\n', 'windows asked: the linux parts run'],
    ['1. the Linux parts, only when both are asked', PARTS_LINUX, "\n    if: ${{ inputs.system == 'both' }}\n", 'linux asked: the linux parts do not run'],
    ['2. the last Linux job, whatever was asked', LAST_LINUX, 'if: ${{ always() }}', 'windows asked, parts ended skipped: the last linux job runs'],
    ['2. the last Windows job, whatever was asked', LAST_WINDOWS, 'if: ${{ always() }}', 'linux asked, parts ended skipped: the last windows job runs'],
    ['3. the last Linux job, not after a red part', LAST_LINUX, "if: ${{ inputs.system != 'windows' }}", 'linux asked, parts ended failure: the last linux job does not run'],
    ['3. the last Windows job, not after a red part', LAST_WINDOWS, "if: ${{ inputs.system != 'linux' }}", 'windows asked, parts ended failure: the last windows job does not run'],
    ['4. a check with a condition of its own', CHECK_LINUX, `if: \${{ hashFiles('reports/**') != '' }}\n        ${CHECK_LINUX}`, 'linux: a step of the last job has a condition of its own'],
    ['4. a check that cannot fail', CHECK_LINUX, `${CHECK_LINUX} || true`, `linux: the last job runs ${CHECK_LINUX} || true`],
    ["4. a check of the other system's reports", CHECK_LINUX, 'run: node scripts/check-test-parts.mjs reports windows 8', 'linux: the last job runs run: node scripts/check-test-parts.mjs reports windows 8'],
    ['4. a check of fewer parts', CHECK_LINUX, 'run: node scripts/check-test-parts.mjs reports linux 3', 'linux: the last job runs run: node scripts/check-test-parts.mjs reports linux 3'],
    ['4. a last job that waits for no part', '\n    needs: test-parts\n', '\n', 'linux: the last job does not wait for the parts'],
    ["4. a last job that takes the other system's reports", 'pattern: vitest-linux-*', 'pattern: vitest-*', 'linux: the last job takes other reports'],
    ['5. a run that does not say what was asked', /^run-name: .*\n/m, '', 'a run does not say which system was asked'],
    ['6. a job shown as green when red', LAST_WINDOWS, `continue-on-error: true\n    ${LAST_WINDOWS}`, 'a red shown as green: continue-on-error: true'],
    ['8. a part whose missing report is a warning', 'if-no-files-found: error', 'if-no-files-found: warn', 'linux: a part with no report is not red'],
    ['7. a condition it does not read', LAST_LINUX, "if: ${{ always() || inputs.system != 'windows' }}", 'a condition this check does not read'],
    ['7. a system it does not know', 'options: [both, linux, windows]', 'options: [both, linux, windows, macos]', 'what can be asked: both, linux, windows, macos'],
  ])('refuses %s', (_, from, to, said) => {
    const changed = CI.replace(from, () => to);
    expect(changed).not.toBe(CI);
    expect(wrong(changed).join('\n')).toContain(said);
  });
});
