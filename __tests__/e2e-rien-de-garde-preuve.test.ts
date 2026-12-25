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
import { A_RELIRE, RELU_EN_ENTIER, fermerEssai, ouvrirEssai, relire } from '../e2e/qa-matrice/rien-de-garde.mjs';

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
  const r = spawnSync(process.execPath, [path.resolve('node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', path.join(FIXTURE, 'playwright.config.ts'), ...args], {
    encoding: 'utf8', cwd: path.resolve('.'), env: { ...process.env, E2E_REEL: '1', ESSAI_CAS: cas, ESSAI_BAC: path.join(home, 'bac'), ESSAI_VALEUR: valeur, ESSAI_SORTIE: run, TMPDIR: home, TEMP: home, TMP: home, ...env },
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
