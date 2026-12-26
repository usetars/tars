/**
 * Every test that opens someone's account is held to one rule (e2e/qa-matrice/rien-de-garde.mjs), wherever it is written, and the
 * others keep their traces. e2e/qa-matrice/essais-reels.mjs says which is which. Every value here is made up.
 * Written before the code: every way it can go wrong. R1 to R22 are in e2e-matrice-rien-de-garde.test.ts.
 *
 * R23. A test on a real account is played as any other: its trace, its pictures and the HTML report are kept.
 * R24. A live test added tomorrow is not known to the rule, and is taken for one without an account.
 * R25. A test said to have no account opens one all the same: its code reads one, or its sandbox leads to one.
 * R26. A test without an account loses its trace or its pictures, or is no longer played.
 * R27. One run plays both kinds: a whole folder, a part of a name, two names, a line number, a name taken for an option's value.
 * R28. A test's process is stopped before it read again what it kept: what it alone had learned is compared with nothing.
 * R29. What every test writes through the shared recorders (a picture a step, its values, the app's trace), or what Playwright
 *      prints of its error, holds the token in a real run.
 * R30. A launcher that adds a report plays a real test; or the refusal does not say how to launch it.
 * R31. The sandbox outlives the run, with the sign-in in it; or what is removed instead is not a sandbox.
 * R32. A key is given by a variable whose name the rule does not know.
 * R33. The account's own folder is read for more than the program the test says, or not at all.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { COMPTES, SANS_COMPTE, demandeReelle, essaisDe, estReel, laissesDeCote } from '../e2e/qa-matrice/essais-reels.mjs';
import { A_RELIRE, RELU_EN_ENTIER, apprendreSecrets, connexionInventee, redactSecrets, refusDe, vraiCompteDans } from '../e2e/qa-matrice/rien-de-garde.mjs';
import { launchSandboxed } from '../e2e/fixture.mjs';

const E2E = path.resolve('e2e');
const ESSAIS = essaisDe(E2E).map((f) => path.relative(E2E, f)).sort();
const LIVE = ESSAIS.filter((f) => f.endsWith('.live.spec.ts'));
const CHEMINS = ESSAIS.map((f) => path.join(E2E, f));
const REELS = ['chrome-without-asking.live.spec.ts', 'cli-matrix.live.spec.ts', 'codex-real.live.spec.ts', 'qwen-code.live.spec.ts', 'tars-rules-read-first.live.spec.ts'];
const faux = (nom: string) => createHash('sha512').update(nom).digest('base64url').replace(/[-_]/g, 'x').slice(0, 48);

let home = '';
let run = '';
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reels-')));
  run = path.join(home, 'run');
  fs.mkdirSync(run);
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); fs.rmSync(home, { recursive: true, force: true }); });
const ecrire = (f: string, v: string | Buffer) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, v); };

describe('R24, R25: which test opens a real account', () => {
  it('those of today, by name', () => {
    expect(LIVE.filter((f) => estReel(f, {})).sort()).toEqual(REELS);
    expect(Object.keys(SANS_COMPTE).sort()).toEqual(LIVE.filter((f) => !REELS.includes(f)));
    for (const [f, quoi] of Object.entries(SANS_COMPTE)) expect(quoi.length, `${f}: what answers instead of an account`).toBeGreaterThan(10);
  });
  it('a live test nobody declared is one', () => expect(estReel('demain.live.spec.ts', {})).toBe(true));
  it('a test that takes a real account only when it is given one', () => {
    expect(estReel('hermes-one-session.spec.ts', {})).toBe(false);
    expect(estReel('hermes-one-session.spec.ts', { TARS_HERMES_LIVE_URL: 'http://127.0.0.1:1' })).toBe(true);
  });
  // What reads the account's folder, or a key it is given. Its own binary, looked for there, opens nothing.
  const SIGNES = /\bos\.(?:homedir\(\)|userInfo\(\)\.homedir)(?!, '\.local', '(?:bin'|share', 'claude', 'versions'))|process\.env\.(?!CLAUDE_MGR_API_TOKEN\b)\w*(?:KEY|TOKEN|PASSWORD|SECRET)(?:_\d+)?\b/;
  // Read one by one: a stand-in's code, which runs in the sandbox, on the token Tars mints there; and two benches that run
  // no program and open no account.
  const LUS = ['opencode-pi-mcp.spec.ts', 'agent-goes-on-after-an-outage.spec.ts', 'create-agent-endpoint.spec.ts', 'heap-replica.bench.spec.ts', 'usage-replica.bench.spec.ts'];
  it('no other test reads an account', () => {
    const lisent = ESSAIS.filter((f) => SIGNES.test(fs.readFileSync(path.join(E2E, f), 'utf8')) && !LUS.includes(f));
    expect(lisent.filter((f) => !estReel(f, { TARS_HERMES_LIVE_URL: 'x' })), 'they open an account and are not held to the rule: essais-reels.mjs').toEqual([]);
    // The sign is worth something: it finds those that do.
    expect(lisent).toEqual(expect.arrayContaining(REELS.filter((f) => f !== 'cli-matrix.live.spec.ts')));
  });
  it('one that uses the account\'s own folder says whose sign-in it finds there', () => {
    const chezLui = LIVE.filter((f) => /os\.userInfo\(\)\.homedir/.test(fs.readFileSync(path.join(E2E, f), 'utf8')));
    expect(Object.keys(COMPTES).sort()).toEqual(chezLui.sort());
  });
});

describe('R25: a test that keeps its trace, whose sandbox leads to a real account', () => {
  const lance = { launch: vi.fn(async () => { throw new Error('lancee'); }) };
  const lancer = (env = {}) => launchSandboxed(lance as never, path.join(home, 'bac'), { env });
  beforeEach(() => { vi.stubEnv('E2E_REEL', '0'); lance.launch.mockClear(); fs.mkdirSync(path.join(home, 'bac')); });
  it.skipIf(process.platform === 'win32')('a sign-in linked from outside: not started, and nothing of it is said', async () => {
    const valeur = faux('R25 lien');
    ecrire(path.join(home, 'quelqu-un', 'auth.json'), JSON.stringify({ tokens: { access_token: valeur } }));
    fs.mkdirSync(path.join(home, 'bac', '.codex'));
    fs.symlinkSync(path.join(home, 'quelqu-un', 'auth.json'), path.join(home, 'bac', '.codex', 'auth.json'));
    const err = await lancer().catch((e: Error) => e) as Error;
    expect(err.message).toContain('codex');
    expect(err.message).toContain('essais-reels.mjs');
    expect(err.message).not.toContain(valeur);
    expect(lance.launch).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform === 'win32')('a whole folder linked from outside', () => {
    ecrire(path.join(home, 'quelqu-un', 'auth.json'), '{}');
    fs.symlinkSync(path.join(home, 'quelqu-un'), path.join(home, 'bac', '.codex'));
    expect(vraiCompteDans(path.join(home, 'bac'))).toContain('codex');
  });
  it('a key of the one who runs it, handed to the app or written in the sandbox', async () => {
    const cle = faux('R25 cle');
    vi.stubEnv('E2E_REAL_KEY', cle);
    await expect(lancer({ OPENAI_API_KEY: cle })).rejects.toThrow('E2E_REAL_KEY');
    ecrire(path.join(home, 'bac', '.qwen', 'settings.json'), JSON.stringify({ env: { UNE_CLE: cle } }));
    const err = await lancer().catch((e: Error) => e) as Error;
    expect(err.message).toContain('E2E_REAL_KEY');
    expect(err.message).not.toContain(cle);
    expect(lance.launch).not.toHaveBeenCalled();
  });
  it('made-up sign-ins of its own: started', async () => {
    ecrire(path.join(home, 'bac', '.codex', 'auth.json'), connexionInventee({ tokens: { access_token: faux('R25 invente') } }));
    await expect(lancer({ ANTHROPIC_API_KEY: `sk-ant-api03-e2e-live-${'0'.repeat(80)}` })).rejects.toThrow('lancee');
  });
});

describe('R27: what a command asks for', () => {
  const demande = (...args: string[]) => demandeReelle(['test', ...args], CHEMINS, {});
  it.each([
    [['e2e/codex-real.live.spec.ts']], [['e2e/codex-real.live.spec.ts:36']], [['codex-real.live']], [['e2e/codex-real.live.spec.ts', 'e2e/qwen-code.live.spec.ts']],
    [['-g', 'codex', 'e2e/codex-real.live.spec.ts']], [['--grep=codex', 'e2e/codex-real.live.spec.ts', '--reporter', 'list']], [['--workers', '1', '--', 'e2e/codex-real.live.spec.ts']],
  ])('real tests alone: %j', (args) => expect(demande(...args)).toBe(true));
  it.each([
    [[]], [['e2e/']], [['live.spec']], [['qwen-code']], [['e2e/codex-real.live.spec.ts', 'e2e/surfaces.spec.ts']], [['e2e/state-mod.live.spec.ts']], [['--grep', 'codex-real.live']],
    [['e2e/aucun-essai.spec.ts']], [['e2e/(mal-ecrit']], [['--list']],
  ])('anything else is no real run: %j', (args) => expect(demande(...args)).toBe(false));
  it('and the real tests it leaves aside are named', () => {
    const seuls = REELS.filter((f) => f !== 'cli-matrix.live.spec.ts');
    expect(laissesDeCote(['test'], CHEMINS)).toEqual(seuls);
    expect(laissesDeCote(['test', 'e2e/codex-real.live.spec.ts', 'e2e/surfaces.spec.ts'], CHEMINS)).toEqual(['codex-real.live.spec.ts']);
    expect(laissesDeCote(['test', 'e2e/surfaces.spec.ts'], CHEMINS)).toEqual([]);
  });
});

describe('R23, R26: the project\'s own configuration', () => {
  const lue = async (env: Record<string, string>) => {
    for (const [k, v] of Object.entries({ E2E_REEL: '', E2E_MATRIX: '', TARS_CLI_MATRIX_LIVE: '', TARS_HERMES_LIVE_URL: '', E2E_RUN_DIR: run, ...env })) vi.stubEnv(k, v);
    vi.resetModules();
    return (await import('../playwright.config')).default;
  };
  /** The tests a configuration plays, by project: what Playwright does with testMatch and testIgnore. */
  const joues = (c: Awaited<ReturnType<typeof lue>>, projet: string) => {
    const p = c.projects!.find((x) => x.name === projet);
    const va = (motifs: unknown, f: string) => [motifs].flat().some((m) => (m as RegExp).test(f));
    return p ? CHEMINS.filter((f) => (p.testMatch ? va(p.testMatch, f) : true) && !(p.testIgnore && va(p.testIgnore, f))).map((f) => path.relative(E2E, f)) : [];
  };
  it('a real run: the real tests alone, no trace, no video, no picture, no report, and read again', async () => {
    const c = await lue({ E2E_REEL: '1' });
    expect(joues(c, 'reel')).toEqual(REELS.filter((f) => f !== 'cli-matrix.live.spec.ts'));
    expect(c.projects!.map((p) => p.name)).toEqual(['reel', 'known-errors']);
    expect(c.use).toEqual({ trace: 'off', video: 'off', screenshot: 'off' });
    expect(c.reporter).toEqual([['list']]);
    expect(c.globalSetup).toEqual(['./e2e/qa-matrice/rien-de-garde-run.ts', './e2e/global-setup.mjs']);
  });
  it('any other run: no real test, all the others, and their traces', async () => {
    const c = await lue({});
    expect(process.env.E2E_REEL).toBe('0');
    const tous = joues(c, '');
    expect(tous.filter((f) => REELS.includes(f))).toEqual([]);
    expect(tous).toEqual(expect.arrayContaining(Object.keys(SANS_COMPTE)));
    expect(tous).toHaveLength(ESSAIS.filter((f) => !/(known-errors|\.bench|cli-matrix(\.live)?)\.spec\.ts$/.test(f)).length - (REELS.length - 1));
    expect(c.use).toEqual({ trace: 'retain-on-failure' });
    expect(c.reporter).toEqual([['list'], ['html', { open: 'never', outputFolder: 'e2e/report' }]]);
  });
  it('given a real Hermes, its test is one of the real ones', async () => {
    expect(joues(await lue({ E2E_REEL: '1', TARS_HERMES_LIVE_URL: 'http://127.0.0.1:1' }), 'reel')).toContain('hermes-one-session.spec.ts');
    expect(joues(await lue({ TARS_HERMES_LIVE_URL: 'http://127.0.0.1:1' }), '')).not.toContain('hermes-one-session.spec.ts');
  });
  it('the real matrix is a real run too', async () => {
    await lue({ E2E_REEL: '0', E2E_MATRIX: '1', TARS_CLI_MATRIX_LIVE: '1' });
    expect(process.env.E2E_REEL).toBe('1');
  });
});

describe('R28, R29, R30, R31: under the real runner', () => {
  const FIXTURE = path.resolve('__tests__', 'fixtures', 'matrice', 'essai-reel');
  const valeur = faux('R28');
  const lancer = (cas: string, ...args: string[]) => {
    ecrire(path.join(home, 'bac', '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: valeur } }));
    ecrire(path.join(home, 'valeur.txt'), valeur);
    const r = spawnSync(process.execPath, [path.resolve('node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', path.join(FIXTURE, 'playwright.config.ts'), ...args], {
      encoding: 'utf8', cwd: path.resolve('.'), env: { ...process.env, E2E_REEL: '1', ESSAI_CAS: cas, ESSAI_BAC: path.join(home, 'bac'), ESSAI_VALEUR_DANS: path.join(home, 'valeur.txt'), ESSAI_SORTIE: run, TMPDIR: home, TEMP: home, TMP: home,
        PLAYWRIGHT_JSON_OUTPUT_FILE: path.join(home, 'rapport.json') },
    });
    const dit = `${r.stdout}${r.stderr}`;
    expect(dit).not.toContain(valeur);
    return { code: r.status, dit };
  };
  // Playwright's own note of which tests failed, by number, written once everything has ended.
  const reste = (ou = run) => fs.readdirSync(ou, { recursive: true, encoding: 'utf8' }).filter((f) => fs.statSync(path.join(ou, f)).isFile()).map((f) => path.basename(f)).filter((f) => f !== '.last-run.json').sort();

  it('stopped before it read again: nothing is kept but the refusal', () => {
    const { code, dit } = lancer('tue-seul');
    expect(code).toBe(1);
    expect(dit).toContain('ESSAI REFUSE');
    expect(reste()).toEqual([A_RELIRE]);
    expect(refusDe(run)).toContain('avant d\'avoir relu');
  }, 60_000);
  it('the same in the folder the command names instead (--output)', () => {
    const autre = path.join(home, 'autre');
    expect(lancer('tue-seul', '--output', autre).code).toBe(1);
    expect(reste(autre)).toEqual([A_RELIRE]);
  }, 60_000);
  it('a picture a step is its text, the values are hidden, and the run is not refused for them', () => {
    const { code, dit } = lancer('enregistreurs');
    expect(code, dit).toBe(0);
    expect(reste()).toEqual([RELU_EN_ENTIER, 'etape.txt', 'jeton.txt', 'values.json']);
    const lu = (nom: string) => fs.readFileSync(path.join(run, fs.readdirSync(run, { recursive: true, encoding: 'utf8' }).find((f) => path.basename(f) === nom)!), 'utf8');
    expect(lu('etape.txt')).toBe('Deux agents au travail');
    expect(lu('jeton.txt')).toContain('non garde');
    expect(JSON.parse(lu('values.json'))).toEqual({ reponse: 'Bearer <secret>', suite: 1 });
  }, 60_000);
  it('its own error, not hidden, is printed without the value', () => {
    const { code, dit } = lancer('erreur');
    expect(code).toBe(1);
    expect(dit).toContain('401 pour <secret>');
  }, 60_000);
  it('its sandbox is removed, with the token renewed in it learned first, and what it linked to is left', () => {
    const { code, dit } = lancer('bac-laisse');
    expect(code).toBe(1);
    expect(dit).toContain('garde.txt');
    expect(fs.existsSync(path.join(home, 'bac'))).toBe(false);
    expect(fs.readFileSync(path.join(home, 'compte-lie.txt'), 'utf8')).toBe('la connexion de quelqu un');
  }, 60_000);
  it('a folder that is not straight in the temporary one is no sandbox: named, and not removed', () => {
    const { code, dit } = lancer('bac-ailleurs');
    expect(code).toBe(1);
    expect(dit).toContain('A EFFACER A LA MAIN');
    expect(fs.existsSync(path.join(home, 'ailleurs', 'bac'))).toBe(true);
  }, 60_000);
  it.each([['list,json', 'json'], ['json', 'json'], ['junit', 'junit']])('--reporter=%s is refused before anything is played, and says how to launch it', (reporter, nom) => {
    const { code, dit } = lancer('sain', `--reporter=${reporter}`);
    expect(code).toBe(1);
    expect(dit).toContain(nom);
    expect(dit).toContain('--reporter=list');
    expect(reste()).not.toContain('garde.txt');
  }, 60_000);
});

describe('R32: a key given by a variable', () => {
  const noms = [...new Set(LIVE.concat('hermes-one-session.spec.ts').flatMap((f) => [...fs.readFileSync(path.join(E2E, f), 'utf8').matchAll(/process\.env\.(\w*(?:KEY|TOKEN|PASSWORD|SECRET)(?:_\d+)?)\b/g)].map((m) => m[1])))].filter((n) => n !== 'CLAUDE_MGR_API_TOKEN');
  it('has some to look for', () => expect(noms).toEqual(expect.arrayContaining(['E2E_REAL_KEY', 'TARS_TESTS_KEY_1', 'TARS_HERMES_LIVE_PASSWORD'])));
  it.each(noms)('%s is hidden, even short, even a plain word', (nom) => {
    vi.stubEnv(nom, 'court9x7');
    expect(redactSecrets('avant court9x7 apres')).toBe('avant <secret> apres');
    vi.stubEnv(nom, 'unsimplemot');
    expect(redactSecrets('avant unsimplemot apres')).toBe('avant <secret> apres');
  });
  it('the address it is for is hidden too, without refusing a run for it', () => {
    vi.stubEnv('E2E_REAL_BASE_URL', 'https://endroit.invalid/v1');
    expect(redactSecrets('POST https://endroit.invalid/v1/responses')).toBe('POST <secret>/responses');
  });
});

it('R33: in an account\'s own folder, only the sign-in of the program the test names is read', () => {
  const [sien, autre, tars] = ['sien', 'autre', 'tars'].map((n) => faux(`R33 ${n}`));
  ecrire(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: sien } }));
  ecrire(path.join(home, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: autre } }));
  ecrire(path.join(home, '.tars-private', 'api-token'), tars);
  apprendreSecrets(home, ['claude']);
  expect(redactSecrets(`${sien} ${autre} ${tars}`)).toBe(`<secret> ${autre} ${tars}`);
});
