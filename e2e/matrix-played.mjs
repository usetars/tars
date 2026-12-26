/**
 * The CLI matrix's last word: a shell that was skipped or left out, or a run in which nothing played, is red.
 *
 * Playwright ends at 0 when every test was skipped, and a green that played nothing is worth less than a red. The live
 * twin (cli-matrix.live.spec.ts) skips itself unless it is asked for: that is no red while something else played.
 *
 * One shell alone passes only when E2E_MATRIX_SHELL asked for it, by a word that says it is partial. The run then says
 * so, and leaves in its folder what e2e/matrix-both.mjs reads to put the two together.
 *
 * A Playwright reporter: what onEnd answers is how the run ends. playwright.config.ts gives it to the matrix's project
 * only. Tested in __tests__/scripts/cli-matrix-shells.test.ts.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const FILE = /(^|[\\/])cli-matrix\.spec\.[jt]s$/;
const shellOf = (test) => (FILE.test(test.location.file) ? (test.title.endsWith('(new interface)') ? 'new' : 'classic') : undefined);

/** The code this run played, by its content: two machines agree on it whoever made the commit. */
function treeOf(folder) {
  try { return execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: folder, encoding: 'utf8', stdio: 'pipe' }).trim(); } catch { return null; }
}

export default class MatrixPlayed {
  constructor(options) {
    // Playwright's own word for `--list`, where no test runs.
    this.listing = options?._mode === 'list';
    this.tests = [];
  }

  printsToStdio() {
    return false;
  }

  onBegin(config, suite) {
    this.tests = suite.allTests();
    this.root = config.rootDir;
    this.folder = config.projects[0]?.outputDir;
  }

  onEnd(result) {
    if (this.listing) return undefined;
    const idle = this.tests.filter((test) => !test.results.some((result) => result.status !== 'skipped'));
    const said = idle.filter(shellOf).map((test) => `played nothing: ${test.title}`);
    if (idle.length === this.tests.length) said.push('no test was played');
    const shells = Object.fromEntries(this.tests.filter(shellOf).map((test) => [shellOf(test), test.results.at(-1)?.status ?? 'not played']));
    const partial = process.env.E2E_MATRIX_SHELL;
    // The live twin alone (its own file on the command line) is another run, with no shell of the matrix in it.
    if (!partial && Object.keys(shells).length === 1) said.push(`not in this run: the ${shells.new ? 'classic' : 'new'} shell`);
    for (const line of said) console.error(`[matrix] ${line}`);
    const status = said.length && result.status === 'passed' ? 'failed' : result.status;
    if (Object.keys(shells).length && this.folder) {
      const only = process.env.E2E_MATRIX_ONLY || null;
      fs.mkdirSync(this.folder, { recursive: true });
      fs.writeFileSync(path.join(this.folder, 'matrix-result.json'), JSON.stringify({ tree: treeOf(this.root), only, status, shells }, null, 2));
      if (partial || only) console.error(`[matrix] PARTIAL: ${[partial && `the ${Object.keys(shells)[0]} shell alone`, only && `only ${only}`].filter(Boolean).join(', ')}. The matrix is both shells, every CLI: e2e/matrix-both.mjs`);
    }
    return { status };
  }
}
