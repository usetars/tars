import { defineConfig } from '@playwright/test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEV_PORT } from './e2e/ports.mjs';
import { demandeReelle, laissesDeCote, motifDesReels, sortieDe } from './e2e/qa-matrice/essais-reels.mjs';
import { avantDeJouer, relireEnSortant } from './e2e/qa-matrice/rien-de-garde.mjs';

// One directory per run, named once here in the runner and handed to the
// workers through the environment, which they inherit: each process loads this
// file, and a stamp taken in each would name a different folder. The run's
// artefacts land in it (traces, screenshots, values.json, command.txt), and
// E2E_RUN_DIR names it outright.
process.env.E2E_RUN_DIR ||= path.join('test-results', 'runs', new Date().toISOString().replace(/[:.]/g, '-'));

// A run on a real account keeps no token (e2e/qa-matrice/rien-de-garde.mjs): text only, read again before each of its processes
// ends and once everything has stopped, no report, which nothing would read again, and no other test beside. It is the live
// matrix, or tests that essais-reels.mjs says are real, asked for by name and nothing else. Any other run leaves those aside
// and keeps its traces. Decided once, here in the runner, and handed to the workers.
const live = process.env.E2E_MATRIX === '1' && process.env.TARS_CLI_MATRIX_LIVE === '1';
const dossier = path.join(__dirname, 'e2e');
const essais = fs.readdirSync(dossier).filter(f => f.endsWith('.spec.ts')).map(f => path.join(dossier, f));
const commande = process.argv.slice(2);
if (live) process.env.E2E_REEL = '1';
process.env.E2E_REEL ||= demandeReelle(commande, essais) ? '1' : '0';
const reel = process.env.E2E_REEL === '1';
const deCote = reel || process.env.TEST_WORKER_INDEX !== undefined ? [] : laissesDeCote(commande, essais);
if (deCote.length) console.error(`[e2e] on a real account, so not in this run, which keeps its traces: ${deCote.join(', ')}. Each is played by its own name, with no other spec.`);
const reels = motifDesReels(essais);
// Playwright empties the output folder before anything else: a real run's is new, empty, or one a real test opened.
if (reel && process.env.TEST_WORKER_INDEX === undefined) avantDeJouer(sortieDe(commande) ?? path.resolve(__dirname, process.env.E2E_RUN_DIR ?? ''));
relireEnSortant();

// The check that no tolerated page error has outlived its defect. As a
// teardown it starts once everything above has finished, even after a
// failure and whatever order the files ran in, which is what it needs to
// see the whole run. See e2e/known-errors.spec.ts.
const knownErrors = { name: 'known-errors', testMatch: /known-errors\.spec\.ts$/ };

export default defineConfig({
  testDir: './e2e',
  // One Electron instance drives every surface — keep it serial.
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  outputDir: process.env.E2E_RUN_DIR,
  preserveOutput: 'always',
  retries: 0,
  reporter: reel ? [['list']] : [['list'], ['html', { open: 'never', outputFolder: 'e2e/report' }]],
  // The references beside it are macOS's, read where they have always been, on
  // macOS and Linux alike. Windows draws its own fonts and title bar, so it
  // compares against, and records into, a folder of its own: __screenshots__/win32/.
  snapshotPathTemplate: process.platform === 'win32'
    ? '{testDir}/__screenshots__/{platform}/{arg}{ext}'
    : '{testDir}/__screenshots__/{arg}{ext}',
  // Makes the directory each run's surfaces record their page errors in.
  globalSetup: reel ? ['./e2e/global-setup.mjs', './e2e/qa-matrice/rien-de-garde-run.ts'] : './e2e/global-setup.mjs',
  use: reel ? { trace: 'off', video: 'off', screenshot: 'off' } : { trace: 'retain-on-failure' },
  projects: reel && !live ? [{ name: 'reel', testMatch: reels, teardown: 'known-errors' }, knownErrors] : [
    // Every spec that drives the app. Left unnamed, so test titles and output
    // folders read as they did when this was the only project.
    {
      name: '',
      // The benches are not tests of the product: they sample the main
      // process's heap for minutes, and the replica clones the runner's own
      // ~/.claude/projects. Run only on purpose, below. Nor is the CLI matrix
      // here: its own project, below. Nor a test on a real account: a run of its own, above.
      testIgnore: [/(known-errors|\.bench|cli-matrix(\.live)?)\.spec\.ts$/, reels],
      teardown: 'known-errors',
    },
    knownErrors,
    // The heap benches (e2e/*.bench.spec.ts), there only when asked for:
    // TARS_HEAP_BENCH=1 npx playwright test --project=bench <file>.
    ...(process.env.TARS_HEAP_BENCH === '1' ? [{ name: 'bench', testMatch: /\.bench\.spec\.ts$/ }] : []),
    // The CLI matrix (e2e/cli-matrix.spec.ts, and its live twin, opt-in on top),
    // there only when asked for: every CLI delegating to, messaging and hearing
    // back from every other, 27 minutes for its two shells, which nearly
    // doubled the default suite. Run at every release gate, by `npm run
    // e2e:auto` when a diff touches what a delegation goes through
    // (scripts/scope-checks.mjs), and by hand: `npm run e2e:matrix`.
    ...(process.env.E2E_MATRIX === '1' ? [{ name: 'matrix', testMatch: live ? /cli-matrix\.live\.spec\.ts$/ : /cli-matrix(\.live)?\.spec\.ts$/ }] : []),
  ],
  webServer: {
    // E2E_PORT_OFFSET moves this with every suite's API port: see e2e/ports.mjs.
    // On the loopback only: the server runs with the runner's own HOME, and
    // src/app/api/claude/sessions reads ~/.claude/projects from it. Unless told
    // otherwise, next dev listens on every interface.
    command: `npx next dev -H 127.0.0.1 -p ${DEV_PORT}`,
    url: `http://localhost:${DEV_PORT}`,
    reuseExistingServer: true,
    // The first request compiles the dashboard, in whatever the machine has to
    // spare. On 2026-09-23: 43 s cold at a load average of 195, and two runs
    // started together above 400 both gave up at 120 s, before any surface.
    // The wait ends at the first answer, so a longer one costs a quick server
    // nothing.
    timeout: 300_000,
    // Next dev phones home twice per run (telemetry.nextjs.org, seen leaving
    // the machine by lsof on 2026-09-17). This is merged over process.env by
    // the runner, so nothing else about the environment changes.
    env: { NEXT_TELEMETRY_DISABLED: '1' },
  },
});
