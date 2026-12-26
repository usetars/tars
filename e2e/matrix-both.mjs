#!/usr/bin/env node
// The CLI matrix from what its runs left: green when both shells passed, with every CLI, on the same code.
//
//   node e2e/matrix-both.mjs <run folder> [<run folder>]
//
// For the two shells played on a machine each (E2E_MATRIX_SHELL): each run writes matrix-result.json in its folder
// (e2e/matrix-played.mjs), and neither is the matrix alone. Tested in __tests__/scripts/cli-matrix-shells.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Why these runs are not the matrix; none when they are.
 * @param {Array<{ tree: string | null, only: string | null, status: string, shells: Record<string, string> } | null>} results
 * @returns {string[]}
 */
export function problemsOf(results) {
  const problems = [];
  results.forEach((result, i) => {
    const run = `run ${i + 1}`;
    if (!result) { problems.push(`${run} left no result`); return; }
    if (result.status !== 'passed') problems.push(`${run} ended ${result.status}`);
    if (result.only) problems.push(`${run} played only ${result.only}`);
    if (!result.tree) problems.push(`${run} does not say what code it played`);
  });
  const read = results.filter((result) => result !== null);
  if (new Set(read.map((result) => result.tree)).size > 1) problems.push('the runs were not played on the same code');
  for (const shell of ['classic', 'new']) {
    const ends = read.map((result) => result.shells?.[shell]).filter(Boolean);
    if (ends.length === 0) problems.push(`the ${shell} shell was not played`);
    for (const end of ends) if (end !== 'passed') problems.push(`the ${shell} shell ended ${end}`);
  }
  return problems;
}

function resultOf(run) {
  try { return JSON.parse(fs.readFileSync(path.join(run, 'matrix-result.json'), 'utf8')); } catch { return null; }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const problems = problemsOf(process.argv.slice(2).map(resultOf));
  for (const problem of problems) console.error(`[matrix] ${problem}`);
  if (problems.length === 0) console.log('[matrix] green: both shells, every CLI, the same code');
  process.exit(problems.length ? 1 : 0);
}
