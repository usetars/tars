/**
 * The CLI matrix's last word: a shell that was skipped, or a run in which nothing played, is red.
 *
 * Playwright ends at 0 when every test was skipped, and a green that played nothing is worth less than a red. The live
 * twin (cli-matrix.live.spec.ts) skips itself unless it is asked for: that is no red while something else played.
 *
 * A Playwright reporter: what onEnd answers is how the run ends. playwright.config.ts gives it to the matrix's project
 * only. Tested in __tests__/scripts/cli-matrix-shells.test.ts.
 */
const SHELLS = /(^|[\\/])cli-matrix\.spec\.[jt]s$/;

export default class MatrixPlayed {
  constructor(options) {
    // Playwright's own word for `--list`, where no test runs.
    this.listing = options?._mode === 'list';
    this.tests = [];
  }

  printsToStdio() {
    return false;
  }

  onBegin(_config, suite) {
    this.tests = suite.allTests();
  }

  onEnd(result) {
    if (this.listing) return undefined;
    const idle = this.tests.filter((test) => !test.results.some((result) => result.status !== 'skipped'));
    const said = idle.filter((test) => SHELLS.test(test.location.file)).map((test) => `played nothing: ${test.title}`);
    if (idle.length === this.tests.length) said.push('no test was played');
    for (const line of said) console.error(`[matrix] ${line}`);
    return said.length && result.status === 'passed' ? { status: 'failed' } : undefined;
  }
}
