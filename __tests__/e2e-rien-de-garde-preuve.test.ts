/**
 * What a test on a real account may remove, and what it may not leave (e2e/qa-matrice/rien-de-garde.mjs). Every value is made up.
 * Written before the code: every way it can go wrong. R1 to R22 are in e2e-matrice-rien-de-garde.test.ts, R23 to R33 in
 * e2e-essais-reels.test.ts.
 *
 * Only a test's own folder is ever emptied:
 * R34. The output folder is a link: what it leads to is read, written in or removed, even when that is a test's own.
 * R35. A folder no test opened is read again by hand and loses its files, wherever it is; or a test opens in a folder that already
 *      holds something, and what was there passes for its own; or the sandbox is in the output folder, and goes with it.
 * R36. A folder of the temporary one is removed for its name, or for the number of a process in it.
 * R37. Playwright empties the folder a real run is told to write in, before anything has looked at whose it is.
 *
 * Nothing escapes the rule:
 * R38. A real test in a folder of e2e/, or under another extension, is played as any other; or it is taken for the one without an
 *      account that has its name.
 * R39. A test that keeps its traces starts on a sandbox that holds a copy of a real sign-in, wherever it is in it; or the refusal
 *      says the value; or a made-up sign-in is refused.
 * R40. A secret given by a variable of any name is kept; or an identifier, a path or a commit is taken for one.
 *
 * Nothing stays after a sudden stop:
 * R41. The launcher itself is killed: what its run kept and its sandboxes are still there after the next start. Or that start
 *      empties a run that is still going, or a folder without the proof.
 * R42. command.txt is there before the witness, or holds what was typed as it was typed.
 *
 * What is left reads as what it is:
 * R43. A folder that no test opened, or that lost its witness, is judged by `--read`.
 * R44. The report of an ordinary run does not say which real tests it left aside.
 * R45. The name of an error carries the token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed } from '../e2e/fixture.mjs';
import { SANS_COMPTE, comptesDe, demandeReelle, essaisDe, estReel, laissesDeCote, motifDesReels } from '../e2e/qa-matrice/essais-reels.mjs';
import { A_RELIRE, RELU_EN_ENTIER, fermerEssai, ouvrirEssai, redactSecrets, relire, vraiCompteDans } from '../e2e/qa-matrice/rien-de-garde.mjs';

const faux = (nom: string) => createHash('sha512').update(nom).digest('base64url').replace(/[-_]/g, 'x').slice(0, 48);
const PHOTO = Buffer.from('89504e470d0a1a0a', 'hex');

let home = '';
let run = '';
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preuve-')));
  run = path.join(home, 'run');
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); fs.rmSync(home, { recursive: true, force: true }); });
const ecrire = (f: string, v: string | Buffer) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, v); };

/** Someone's folder: a picture and a text, which must come out as they went in. */
const chezQuelquUn = (...ou: string[]) => {
  const d = path.join(home, ...ou);
  ecrire(path.join(d, 'photo.png'), PHOTO);
  ecrire(path.join(d, 'album', 'lettre.txt'), 'une lettre');
  return d;
};
const intact = (d: string, ...enPlus: string[]) => {
  expect(fs.readdirSync(d).sort()).toEqual(['album', 'photo.png', ...enPlus].sort());
  expect(fs.readFileSync(path.join(d, 'photo.png'))).toEqual(PHOTO);
  expect(fs.readFileSync(path.join(d, 'album', 'lettre.txt'), 'utf8')).toBe('une lettre');
};

/** The real runner on the bench of __tests__/fixtures/matrice/essai-reel. */
const FIXTURE = path.resolve('__tests__', 'fixtures', 'matrice', 'essai-reel');
const valeur = faux('R34');
const lancer = (cas: string, env: Record<string, string> = {}, ...args: string[]) => {
  ecrire(path.join(home, 'bac', '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: valeur } }));
  ecrire(path.join(home, 'valeur.txt'), valeur);
  const r = spawnSync(process.execPath, [path.resolve('node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', path.join(FIXTURE, 'playwright.config.ts'), ...args], {
    encoding: 'utf8', cwd: path.resolve('.'), env: { ...process.env, E2E_REEL: '1', ESSAI_CAS: cas, ESSAI_BAC: path.join(home, 'bac'), ESSAI_VALEUR_DANS: path.join(home, 'valeur.txt'), ESSAI_SORTIE: run, TMPDIR: home, TEMP: home, TMP: home, ...env },
  });
  return { code: r.status, dit: `${r.stdout}${r.stderr}` };
};
/** The rule around another bench. */
const autour = (sortie: string, bac: string, ...commande: string[]) => {
  const r = spawnSync(process.execPath, [path.resolve('e2e', 'qa-matrice', 'relire.mjs'), sortie, bac, ...(commande.length ? ['--', process.execPath, '-e', ...commande] : [])], { encoding: 'utf8', cwd: path.resolve('.') });
  return { code: r.status, dit: `${r.stdout}${r.stderr}` };
};

describe.skipIf(process.platform === 'win32')('R34: an output folder that is a link', () => {
  let cible = '';
  beforeEach(() => {
    // The strictest case: the folder behind is a test's own, so that only the link can be what refuses.
    cible = path.join(home, 'cible');
    ouvrirEssai(cible);
    chezQuelquUn('cible');
    fs.symlinkSync(cible, run, 'dir');
  });
  it.each<[string, (d: string) => unknown]>([['opened', ouvrirEssai], ['read again', relire], ['closed', fermerEssai]])('%s: refused, and nothing behind it moves', (_quoi, faire) => {
    expect(() => faire(run)).toThrow('un lien');
    expect(() => faire(`${run}${path.sep}`)).toThrow('un lien');
    intact(cible, A_RELIRE);
  });
  it('by hand', () => {
    fs.mkdirSync(path.join(home, 'bac'));
    for (const commande of [[], ['0']]) {
      const { code, dit } = autour(run, path.join(home, 'bac'), ...commande);
      expect(code, dit).toBe(2);
      expect(dit).toContain('un lien');
    }
    intact(cible, A_RELIRE);
  });
  it('under the real runner: nothing is played', () => {
    const { code, dit } = lancer('sain');
    expect(code).toBe(1);
    expect(dit).toContain('un lien');
    expect(fs.lstatSync(run).isSymbolicLink()).toBe(true);
    intact(cible, A_RELIRE);
  }, 60_000);
});

describe('R35: only a folder a test opened is emptied', () => {
  let bac = '';
  beforeEach(() => { bac = path.join(home, 'bac'); fs.mkdirSync(bac); });
  it.each([['in the home', ['Pictures']], ['deeper', ['Documents', 'voyage', '2026']]])('by hand, %s: refused, with a command or without', (_quoi, ou) => {
    const d = chezQuelquUn(...ou);
    for (const commande of [[], ['require("fs").writeFileSync("/nulle-part/x", "")']]) {
      const { code, dit } = autour(d, bac, ...commande);
      expect(code, dit).toBe(2);
      expect(dit).toContain('aucun essai');
    }
    intact(d);
  });
  it('a file that has the name of the witness, and not its first line, proves nothing', () => {
    const d = chezQuelquUn('Pictures');
    ecrire(path.join(d, A_RELIRE), 'ma liste de livres a relire\n');
    expect(autour(d, bac).code).toBe(2);
    expect(() => relire(d)).toThrow('aucun essai');
    expect(() => fermerEssai(d)).toThrow('aucun essai');
    intact(d, A_RELIRE);
  });
  it('a test does not open where something already is, and leaves no witness there', () => {
    const d = chezQuelquUn('Pictures');
    expect(() => ouvrirEssai(d)).toThrow('aucun essai');
    intact(d);
  });
  it('a sandbox in the output folder: refused, though a test opened it', () => {
    ouvrirEssai(run);
    const dedans = chezQuelquUn('run', 'bac');
    const { code, dit } = autour(run, dedans);
    expect(code, dit).toBe(2);
    intact(dedans);
  });
  it('a new folder, an empty one, and one a test read in full: opened, and read again', () => {
    const ecris = `require('fs').writeFileSync(${JSON.stringify(path.join(run, 'photo.png'))}, Buffer.from('89504e470d0a1a0a', 'hex'))`;
    expect(autour(run, bac, '0').code).toBe(0);
    expect(fs.readdirSync(run)).toEqual([RELU_EN_ENTIER]);
    expect(autour(run, bac, ecris).code).toBe(4);
    expect(fs.readdirSync(run)).toEqual([A_RELIRE]);
    fs.mkdirSync(path.join(home, 'vide'));
    expect(autour(path.join(home, 'vide'), bac, '0').code).toBe(0);
  });
});

it('R36: a folder of the temporary one goes when the run noted it, never for its name', () => {
  const { code, dit } = lancer('voisin');
  expect(code, dit).toBe(0);
  const voisins = fs.readdirSync(home).filter((d) => d.startsWith('dorothy-e2e-matrix-live-'));
  expect(voisins).toHaveLength(1);
  intact(path.join(home, voisins[0]));
}, 60_000);

it.each([['its own setting', false], ['--output', true]])('R37: a real run told by %s to write in someone\'s folder does not start, and empties nothing', (_quoi, option) => {
  const d = chezQuelquUn('Pictures');
  const { code, dit } = option ? lancer('sain', {}, '--output', d) : lancer('sain', { ESSAI_SORTIE: d });
  expect(code).toBe(1);
  expect(dit).toContain('aucun essai');
  intact(d);
}, 60_000);

describe('R38: a real test, wherever it is and whatever its extension', () => {
  const E2E = path.resolve('e2e');
  const NOMS = ['demain.live.spec.ts', 'demain.live.test.ts', 'demain.live.spec.tsx', 'demain.live.spec.mts', 'demain.live.spec.cjs', 'demain.live.test.jsx'];
  it('is found in every folder, under each extension Playwright plays', () => {
    const d = path.join(home, 'e2e');
    const essais = [...NOMS, path.join('sous', 'demain.live.spec.ts'), path.join('sous', 'plus', 'bas.spec.ts')].map((f) => path.join(d, f));
    for (const f of [...essais, path.join(d, 'fixture.mjs'), path.join(d, 'sous', 'demain.live.md')]) ecrire(f, '');
    expect(essaisDe(d)).toEqual([...essais].sort());
  });
  it.each([...NOMS, path.join('sous', 'demain.live.spec.ts'), path.join('sous', 'plus', 'demain.live.test.mjs')])('%s is one, left aside by an ordinary run and named', (nom) => {
    const [ici, autre] = [path.join(E2E, nom), path.join(E2E, 'surfaces.spec.ts')];
    expect(estReel(nom, {})).toBe(true);
    expect(motifDesReels([ici, autre]).test(ici)).toBe(true);
    expect(motifDesReels([ici, autre]).test(autre)).toBe(false);
    expect(laissesDeCote(['test'], [ici, autre])).toEqual([nom.split(path.sep).join('/')]);
    expect(demandeReelle(['test', `e2e/${nom.split(path.sep).join('/')}`], [ici, autre], {})).toBe(true);
  });
  it.each([Object.keys(SANS_COMPTE)[0], 'cli-matrix.live.spec.ts', 'chrome-without-asking.live.spec.ts'])('its name in another folder, %s, gives it nothing', (nom) => {
    const [vrai, homonyme] = [path.join(E2E, nom), path.join(E2E, 'sous', nom)];
    expect(estReel(homonyme, {})).toBe(true);
    const motif = motifDesReels([vrai, homonyme]);
    expect(motif.test(homonyme)).toBe(true);
    expect(motif.test(vrai)).toBe(nom.startsWith('chrome'));
    expect(comptesDe(homonyme)).toBeUndefined();
  });
  it('the test that names the account it uses still has it', () => expect(comptesDe(path.join(E2E, 'chrome-without-asking.live.spec.ts'))).toEqual(['claude']));
});

describe('R39: a test that keeps its traces, on a copy of a real sign-in', () => {
  const lance = { launch: vi.fn(async () => { throw new Error('lancee'); }) };
  let [moi, bac] = ['', ''];
  beforeEach(() => {
    [moi, bac] = [path.join(home, 'moi'), path.join(home, 'bac')];
    fs.mkdirSync(bac);
    lance.launch.mockClear();
    vi.stubEnv('E2E_REEL', '0');
    // The account's own folder, for this process: a made-up one.
    vi.stubEnv('HOME', moi);
    vi.stubEnv('USERPROFILE', moi);
  });
  const connexion = (v: string) => JSON.stringify({ tokens: { access_token: v, token_type: 'authorization_code', account_id: 'un-compte' } });
  it.each([['at its place', ['.codex', 'auth.json']], ['in another folder', ['ailleurs', 'codex-home', 'auth.json']], ['in a settings file of another program', ['.qwen', 'settings.json']]])('%s: not started, and the value is not said', async (_quoi, ou) => {
    const jeton = faux(`R39 ${ou.join('/')}`);
    ecrire(path.join(moi, '.codex', 'auth.json'), connexion(jeton));
    ecrire(path.join(bac, ...ou), JSON.stringify({ env: { X: 1 }, copie: jeton }));
    const err = await launchSandboxed(lance as never, bac, {}).catch((e: Error) => e) as Error;
    expect(err.message).toContain('codex');
    expect(err.message).toContain('essais-reels.mjs');
    for (let i = 0; i + 8 <= jeton.length; i++) expect(err.message).not.toContain(jeton.slice(i, i + 8));
    expect(lance.launch).not.toHaveBeenCalled();
  });
  it('handed to the app by a variable', () => {
    const jeton = faux('R39 variable');
    ecrire(path.join(moi, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: jeton } }));
    expect(vraiCompteDans(bac, { CLAUDE_CODE_OAUTH_TOKEN: jeton })).toContain('claude');
  });
  it.skipIf(process.platform === 'win32')('a link to it, in another folder of the sandbox', () => {
    ecrire(path.join(moi, '.codex', 'auth.json'), connexion(faux('R39 lien')));
    fs.mkdirSync(path.join(bac, 'codex-home'));
    fs.symlinkSync(path.join(moi, '.codex', 'auth.json'), path.join(bac, 'codex-home', 'auth.json'));
    expect(vraiCompteDans(bac)).toContain('hors du bac');
  });
  it('a made-up sign-in that shares its plain words with the real one: started', async () => {
    ecrire(path.join(moi, '.codex', 'auth.json'), connexion(faux('R39 vrai')));
    ecrire(path.join(bac, '.codex', 'auth.json'), connexion(faux('R39 invente')));
    await expect(launchSandboxed(lance as never, bac, {})).rejects.toThrow('lancee');
  });
  it('what was read to compare is not kept in mind', () => {
    const jeton = faux('R39 memoire');
    ecrire(path.join(moi, '.codex', 'auth.json'), connexion(jeton));
    expect(vraiCompteDans(bac)).toBe('');
    expect(redactSecrets(jeton)).toBe(jeton);
  });
});

describe('R40: a secret given by a variable of any name', () => {
  beforeEach(() => ouvrirEssai(run));
  it.each(['GEMINI_KEY', 'OPENROUTER_KEY', 'MOTDEPASSE_PASS', 'GITHUB_PAT', 'UN_JWT', 'SERVICE_CREDENTIAL', 'SESSION_COOKIE', 'GEMINI_KEY_2'])('%s, even short', (nom) => {
    vi.stubEnv(nom, 'court9x7');
    ecrire(path.join(run, 'app.log'), 'avant court9x7 apres');
    expect(redactSecrets('avant court9x7 apres')).toBe('avant <secret> apres');
    expect(relire(run).refus.map((r) => r.nom)).toEqual(['app.log']);
  });
  it('a name that says nothing: its value has the look of a token', () => {
    const jeton = faux('R40');
    vi.stubEnv('RIEN_A_VOIR', jeton);
    ecrire(path.join(run, 'app.log'), `avant ${jeton} apres`);
    expect(redactSecrets(jeton)).toBe('<secret>');
    expect(relire(run).refus.map((r) => r.nom)).toEqual(['app.log']);
  });
  it.each([
    ['an identifier', '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed'], ['a commit', '134e0e72f07e9b898d9de95363e15dba2fcd4d1c'], ['a branch and its commit', 'arbre-134e0e72f07e9b898d9de95363e15dba2fcd4d1c'], ['a path', '/home/quelqu-un/arbre/9f8e7d6c5b4a39281706abcd'],
    ['a run directory', 'test-results/runs/2026-12-25T18-07-00-000Z'], ['an address', 'https://endroit.invalid/v1/9f8e7d6c5b4a39281706abcd'], ['words', 'un-reglage-ordinaire-de-ce-banc'], ['a bus', 'unix:path=/tmp/dbus-9f8e7d6c5b,guid=9f8e7d6c5b4a39281706abcd'],
  ])('%s is not one', (_quoi, texte) => {
    vi.stubEnv('RIEN_A_VOIR', texte);
    ecrire(path.join(run, 'app.log'), `avant ${texte} apres`);
    expect(redactSecrets(texte)).toBe(texte);
    expect(relire(run).refus).toEqual([]);
  });
  it('the endpoint\'s name is hidden, and refuses nothing', () => {
    const nom = `ep-${createHash('md5').update('R40').digest('hex')}`;
    vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_ID', nom);
    ecrire(path.join(run, 'agents.json'), nom);
    expect(redactSecrets(nom)).toBe('<secret>');
    expect(relire(run).refus).toEqual([]);
  });
});
