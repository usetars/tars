import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { choose, readTree, OWNERS, OUTSIDE, WITH_AN_ACCOUNT } from '../../scripts/choose-tests.mjs';

/**
 * Which tests a pull request's changed files can break (BAC-1123). For a pull request only: the whole suite is played
 * on each train's head and before each version, and the whole matrix before each version.
 *
 * A wrong skip hides a defect, so a doubt always plays more. The ways the rule can be wrong, written before it:
 *  1. a file nobody classified chooses less than everything;
 *  2. a file the window's shell uses is taken for one page's own, and only that page's specs play;
 *  3. an import built at run time (`import(`../${x}`)`) or a file a test reads or runs hides that test: nothing in its
 *     imports names the changed file (role-sites and health-samples, the two real defects imports alone let through);
 *  4. a change to an IPC handler leaves out the specs of the pages that call it, since no import goes from one to the
 *     other;
 *  5. a handler's channel nobody finds in the preload bridge is read as "no page calls it";
 *  6. a shell hook, the state mod, a prompt, a settings file or a worker started by its path, which nothing imports,
 *     chooses nothing;
 *  7. a change to an MCP server leaves out its contract, which no test suite plays (#982), or the specs that start it;
 *  8. a file taken away is looked for in the tree, found nowhere, and chooses nothing;
 *  9. a helper of the specs, or the suite's configuration, chooses only the files whose name changed;
 * 10. the types of a changed test are read by no compiler: tsconfig.json leaves e2e/ and __tests__/ out (#1000);
 * 11. a change only a real CLI can judge (#1002, #1014) passes with the stand-ins alone, and nobody is told;
 * 12. a CLI whose real test is not in the repository is passed over in silence;
 * 13. no changed file at all is read as nothing to play;
 * 14. a page whose name no spec writes chooses no spec;
 * 15. the changelog, which every pull request changes and sixty specs import, plays them all, and nobody uses the rule;
 * 16. the rule is used on a train or on main, where everything must play;
 * 17. a change that looks like words alone changes what runs: a string, a directive, a comment a bundler obeys;
 * 18. an API route is taken for its server's alone while a hook, a mod or another part of the app calls it too;
 * 19. a pull request is asked for a test that spends tokens or needs an account, or such a test is dropped unsaid;
 * 20. a new test with a real CLI is taken for one that spends tokens, and no pull request plays it;
 * 21. a pull request that changes a test which spends tokens is not asked to play it.
 */

const APP: Record<string, string> = {
  'package.json': '{}',
  'electron/main.ts': "import './core/hub'; import './handlers/vault-handlers'; import './handlers/new-handlers';",
  'electron/preload.ts': "const api = { vault: { list: () => ipcRenderer.invoke('vault:list') }, odd: { go: () => ipcRenderer.invoke('odd:go') } };",
  'electron/core/hub.ts': "import '../services/shared'; export const hub = 1;",
  'electron/services/shared.ts': 'export const shared = 1;',
  'electron/services/vault-store.ts': 'export const store = 1;',
  'electron/services/worker.ts': 'export const started = "by its path";',
  'electron/services/api-server.ts': "import './api-routes/vault-routes'; import './api-routes/kanban-routes';",
  'electron/services/api-routes/vault-routes.ts': "app.get('/api/vault/documents'); app.put(/^\\/api\\/vault\\/documents\\/([^/]+)$/);",
  'electron/services/api-routes/kanban-routes.ts': "app.get('/api/kanban/tasks');",
  'mcp-vault/src/index.ts': "call('/api/vault/documents');",
  'hooks/session-start.sh': 'curl "$URL/api/kanban/tasks"',
  'electron/providers/kilo-provider.ts': 'export const kilo = 1;',
  'electron/handlers/vault-handlers.ts': "import '../services/vault-store'; import '../services/shared'; ipcMain.handle('vault:list', () => []);",
  'electron/handlers/new-handlers.ts': "ipcMain.handle('new:thing', () => 1);",
  'src/app/layout.tsx': "import '../components/Shell';",
  'src/components/Shell.tsx': "const P = dynamic(() => import('@/app/vault/page')); import '@/components/Both'; import '@/data/changelog';",
  'src/components/Both.tsx': 'export const both = 1;',
  'src/components/VaultList.tsx': 'export const list = 1;',
  'src/components/BoardPicker.tsx': 'window.electronAPI.vault.list();',
  'src/app/vault/page.tsx': "import '@/components/VaultList'; import '@/components/Both'; window.electronAPI.vault.list();",
  'src/app/kanban/page.tsx': "import '@/components/BoardPicker';",
  'src/data/changelog.ts': 'export const changelog = [];',
  'hooks/on-stop.sh': 'exit 0',
  'mcp-x/src/index.ts': 'export {};',
  'e2e/fixture.mjs': '// seeds a vault',
  'e2e/helper.mjs': 'export const h = 1;',
  'playwright.config.ts': "import './e2e/setup.mjs';",
  'e2e/setup.mjs': '',
  'e2e/surfaces.spec.ts': "import { x } from './fixture.mjs';",
  'e2e/vault-tree.spec.ts': "import './fixture.mjs'; import { changelog } from '../src/data/changelog'; goto('/vault');",
  'e2e/board.spec.ts': "import './fixture.mjs'; import './helper.mjs'; goto('/kanban');",
  'e2e/tray.spec.ts': "import './fixture.mjs'; goto('/tray-panel');",
  'e2e/server.spec.ts': "spawn('mcp-x/dist/bundle.js');",
  'e2e/cli-matrix.spec.ts': "import './fixture.mjs';",
  'e2e/real-codex.live.spec.ts': "// the real codex",
  'e2e/codex-real.live.spec.ts': "// the real codex, signed in",
  '__tests__/vault-store.test.ts': "import { store } from '../electron/services/vault-store';",
  '__tests__/hub.test.ts': "import { hub } from '../electron/core/hub';",
  '__tests__/alone.test.ts': 'const a = 1;',
  '__tests__/scan.test.ts': "fs.readdirSync(path.join(__dirname, '../src'));",
  '__tests__/late.test.ts': 'await import(`../electron/${name}`);',
  '__tests__/mocked.test.ts': "vi.mock('../electron/services/vault-store', () => ({}));",
};
const tree = readTree({ files: Object.keys(APP), read: (f: string) => APP[f] });
const of = (...files: string[]) => choose(files, tree);

describe('which end to end specs a change plays', () => {
  it('plays everything for a file nobody classified (1)', () => {
    for (const f of ['electron/core/hub.ts', 'electron/handlers/new-handlers.ts', 'brand/new.xyz']) {
      expect(of(f).e2e.all, f).toBe(true);
      expect(of(f).matrix, f).toBe(true);
    }
  });

  it("plays a page's own specs for a file only that page uses, and always the surfaces", () => {
    const c = of('src/components/VaultList.tsx');
    expect(c.e2e).toMatchObject({ all: false, files: ['e2e/surfaces.spec.ts', 'e2e/vault-tree.spec.ts'] });
    expect(c.matrix).toBe(false);
  });

  it('plays everything for a file the shell uses too, whichever page uses it (2)', () => {
    expect(of('src/components/Both.tsx').e2e.all).toBe(true);
    expect(of('electron/services/shared.ts').e2e.all).toBe(true);
  });

  it('plays the specs of every page that calls a changed handler, which no import tells (4)', () => {
    const files = of('electron/services/vault-store.ts').e2e.files;
    expect(files).toContain('e2e/vault-tree.spec.ts');
    expect(files, 'the board calls vault.list through BoardPicker').toContain('e2e/board.spec.ts');
    expect(files).not.toContain('e2e/tray.spec.ts');
  });

  it('plays everything when a channel is not found in the bridge (5)', () => {
    const lost = readTree({ files: Object.keys(APP), read: (f: string) => (f === 'electron/preload.ts' ? 'const api = {};' : APP[f]) });
    expect(choose(['electron/services/vault-store.ts'], lost).e2e.all).toBe(true);
  });

  it('plays everything for what is run or read by its path (6)', () => {
    for (const f of ['hooks/on-stop.sh', 'electron/services/worker.ts', 'package.json', 'mods/tars-state/hooks.js', 'electron/resources/agent-instructions.md']) {
      expect(of(f).e2e.all, f).toBe(true);
      expect(of(f).unit.all, f).toBe(true);
    }
  });

  it('plays everything for a file taken away, except a test (8)', () => {
    expect(of('src/components/Gone.tsx').e2e.all).toBe(true);
    expect(of('src/components/Gone.tsx').unit.all).toBe(true);
    expect(of('__tests__/gone.test.ts').unit.all).toBe(false);
  });

  it("plays the specs that use a changed helper, and everything for the suite's own configuration (9)", () => {
    expect(of('e2e/helper.mjs').e2e.files).toEqual(['e2e/board.spec.ts']);
    expect(of('e2e/setup.mjs').e2e.all).toBe(true);
    expect(of('playwright.config.ts').e2e.all).toBe(true);
    expect(of('e2e/fixture.mjs').matrix).toBe(true);
    expect(of('e2e/tray.spec.ts').e2e.files).toEqual(['e2e/tray.spec.ts']);
    expect(of('e2e/cli-matrix.spec.ts').matrix).toBe(true);
  });

  it('plays everything when a page has no spec that names it (14)', () => {
    const quiet = readTree({ files: Object.keys(APP).filter(f => f !== 'e2e/vault-tree.spec.ts'), read: (f: string) => APP[f] });
    expect(choose(['src/components/VaultList.tsx'], quiet).e2e.all).toBe(true);
  });

  it('does not play the specs that only import the changelog (15)', () => {
    expect(of('src/data/changelog.ts').e2e).toMatchObject({ all: false, files: ['e2e/surfaces.spec.ts'] });
  });

  it('plays everything with nothing to compare, on a train and on main (13, 16)', () => {
    for (const c of [choose([], tree), choose(['README.md'], tree, { branch: 'train/3.0.0' }), choose(['README.md'], tree, { branch: 'main' })]) {
      expect(c.e2e.all).toBe(true);
      expect(c.unit.all).toBe(true);
      expect(c.matrix).toBe(true);
    }
  });
});

describe('what a change to the words alone plays (17)', () => {
  const was = (file: string, before: string) => choose([file], tree, { before: () => before });
  const f = 'electron/core/hub.ts';

  it('plays the unit files that read the repository, and nothing else, for a comment or a type', () => {
    const c = was(f, `// what it was\n${APP[f]}`);
    expect(c.e2e).toMatchObject({ all: false, files: [] });
    expect(c.matrix).toBe(false);
    expect(c.live).toEqual({ files: [], outside: [], later: [], none: [] });
    expect(c.unit.files).toEqual(['__tests__/late.test.ts', '__tests__/scan.test.ts']);
  });

  it('plays everything when what runs changes, or when a comment is one a bundler obeys', () => {
    for (const before of [APP[f].replace('= 1', '= 2'), `'use client';\n${APP[f]}`, `/* webpackIgnore: true */ ${APP[f]}`, '']) {
      expect(was(f, before).e2e.all, before).toBe(true);
    }
  });

  it('plays no spec for a declaration file or the site, which the app never runs', () => {
    const with2 = readTree({ files: [...Object.keys(APP), 'src/types/electron.d.ts', 'landing/src/page.tsx'], read: (x: string) => APP[x] ?? 'declare const a: 1;' });
    for (const x of ['src/types/electron.d.ts', 'landing/src/page.tsx']) expect(choose([x], with2, { before: () => 'declare const a: 2;' }).e2e, x).toMatchObject({ all: false, files: [] });
  });

  it('plays everything for a file that was not there, or whose old text nobody gives', () => {
    expect(choose([f], tree, { before: () => null }).e2e.all).toBe(true);
    expect(of(f).e2e.all).toBe(true);
  });
});

describe('an API route (18)', () => {
  it("plays its server's specs and contract when that server alone calls it", () => {
    const c = of('electron/services/api-routes/vault-routes.ts');
    expect(c.e2e).toMatchObject({ all: false, files: ['e2e/surfaces.spec.ts', 'e2e/vault-tree.spec.ts'] });
    expect(c.commands.join('\n')).toContain('mcp-servers.contract.mjs');
  });

  it('plays everything when a shell hook calls it too', () => {
    expect(of('electron/services/api-routes/kanban-routes.ts').e2e.all).toBe(true);
  });
});

describe('which unit files a change plays', () => {
  it('plays those whose imports reach it, a mock included, and always those that read the repository (3)', () => {
    expect(of('electron/services/vault-store.ts').unit.files).toEqual([
      '__tests__/late.test.ts', '__tests__/mocked.test.ts', '__tests__/scan.test.ts', '__tests__/vault-store.test.ts',
    ]);
  });

  it('plays those that read the repository for a document too', () => {
    expect(of('README.md').unit.files).toEqual(['__tests__/late.test.ts', '__tests__/scan.test.ts']);
    expect(of('README.md').e2e).toMatchObject({ all: false, files: [] });
  });
});

describe('what no suite plays, and the choice names', () => {
  it("names the MCP servers' contract, and the specs that start the server (7)", () => {
    const c = of('mcp-x/src/index.ts');
    expect(c.commands.join('\n')).toContain('mcp-servers.contract.mjs');
    expect(c.e2e.files).toContain('e2e/server.spec.ts');
  });

  it('names the types of the tests that changed (10)', () => {
    expect(of('e2e/tray.spec.ts').types).toEqual(['e2e/tray.spec.ts']);
    expect(of('src/components/VaultList.tsx').types).toEqual([]);
  });

  it('names the real CLIs, and says which has no test in the repository (11, 12)', () => {
    expect(of('electron/core/hub.ts').live.files).toEqual(['e2e/real-codex.live.spec.ts']);
    expect(of('electron/core/hub.ts').live.outside).toEqual(Object.values(OUTSIDE));
    expect(of('electron/providers/kilo-provider.ts').live).toEqual({ files: [], outside: [OUTSIDE.kilo], later: [], none: [] });
    expect(of('src/components/VaultList.tsx').live).toEqual({ files: [], outside: [], later: [], none: [] });
    expect(of('electron/core/hub.ts', 'electron/providers/kilo-provider.ts').live.files, "one CLI's file takes nothing off another's").toEqual(['e2e/real-codex.live.spec.ts']);
  });

  it('says a CLI has no test with the real program (12)', () => {
    const grok = readTree({ files: [...Object.keys(APP), 'electron/providers/grok-provider.ts'], read: (f: string) => APP[f] ?? 'export const grok = 1;' });
    expect(choose(['electron/providers/grok-provider.ts'], grok).live).toEqual({ files: [], outside: [], later: [], none: ['grok'] });
  });

  it('leaves the tests that spend tokens to the version, and says which (19)', () => {
    for (const f of ['electron/core/hub.ts', 'hooks/on-stop.sh', 'package.json']) {
      expect(of(f).live.files, f).toEqual(['e2e/real-codex.live.spec.ts']);
      expect(of(f).live.later, f).toEqual(['e2e/codex-real.live.spec.ts']);
    }
  });

  it('asks for a test that spends tokens when the pull request changes it (21)', () => {
    expect(of('e2e/codex-real.live.spec.ts').live).toEqual({ files: ['e2e/codex-real.live.spec.ts'], outside: [], later: [], none: [] });
    expect(of('e2e/codex-real.live.spec.ts', 'electron/core/hub.ts').live.later, 'asked for once').toEqual([]);
  });
});

describe('the table, against the repository itself', () => {
  const files = execFileSync('git', ['ls-files'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(f => f && fs.existsSync(f));

  it('names only files that exist', () => {
    for (const f of Object.keys(OWNERS)) expect(files, f).toContain(f);
  });

  it('names only tests that exist among those that need an account, and leaves the others to every pull request (20)', () => {
    for (const f of Object.keys(WITH_AN_ACCOUNT)) expect(files, f).toContain(f);
    const live = files.filter(f => /^e2e\/.*\.live\.spec\.ts$/.test(f));
    const c = choose(['package.json'], readTree({ files, read: (f: string) => fs.readFileSync(f, 'utf8') }));
    expect(c.live.files).toEqual(live.filter(f => !WITH_AN_ACCOUNT[f as keyof typeof WITH_AN_ACCOUNT]).sort());
  });

  it('leaves no CLI test named outside the repository once it is in it', () => {
    for (const f of Object.values(OUTSIDE)) expect(files, `${f} is in the repository now: take it off OUTSIDE`).not.toContain(f);
  });
});
