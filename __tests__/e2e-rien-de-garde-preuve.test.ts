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
 * R39. A test that keeps its traces starts on a sign-in without the mark of the made-up ones, wherever it is in the sandbox: a whole
 *      one, one with the mark on a part of it, one that cannot be read. Or the refusal says more than the program's name; or a
 *      made-up sign-in is refused, even once its program wrote it again; or one of our tests makes one without the mark.
 * R46. To know whose a sign-in is, something outside the sandbox is opened, were it to forget it at once.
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
import { pathToFileURL } from 'url';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import nodeFs from 'node:fs';
import nodeOs from 'node:os';
import { launchSandboxed } from '../e2e/fixture.mjs';
import { SANS_COMPTE, comptesDe, demandeReelle, essaisDe, estReel, laissesDeCote, motifDesReels } from '../e2e/qa-matrice/essais-reels.mjs';
import { writeCommand } from '../e2e/global-setup.mjs';
import { A_RELIRE, MARQUE, PROGRAMMES, RELU_EN_ENTIER, connexionInventee, erreurMasquee, fermerEssai, ouvrirEssai, redactSecrets, refusDe, relire, reprendreLesArrets, tenirOuverts, vraiCompteDans } from '../e2e/qa-matrice/rien-de-garde.mjs';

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

/** The real runner on the bench of __tests__/fixtures/matrice/essai-reel, from this test's own folder: what a killed one leaves is found there, and by no other test. */
const FIXTURE = path.resolve('__tests__', 'fixtures', 'matrice', 'essai-reel');
const valeur = faux('R34');
const lancer = (cas: string, env: Record<string, string> = {}, ...args: string[]) => {
  ecrire(path.join(home, 'bac', '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: valeur } }));
  ecrire(path.join(home, 'valeur.txt'), valeur);
  // e2e/fixture.mjs reads this one from the folder it is started in.
  const splash = path.join('src', 'components', 'Splash.tsx');
  ecrire(path.join(home, splash), fs.readFileSync(path.resolve(splash)));
  const r = spawnSync(process.execPath, [path.resolve('node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', path.join(FIXTURE, 'playwright.config.ts'), ...args], {
    encoding: 'utf8', cwd: home, env: { ...process.env, E2E_REEL: '1', ESSAI_CAS: cas, ESSAI_BAC: path.join(home, 'bac'), ESSAI_VALEUR_DANS: path.join(home, 'valeur.txt'), ESSAI_SORTIE: run, TMPDIR: home, TEMP: home, TMP: home, ...env },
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
    // Playwright's own note, all that is left of a run that was refused before it opened.
    ecrire(path.join(home, 'refuse', '.last-run.json'), '{}');
    expect(autour(path.join(home, 'refuse'), bac, '0').code).toBe(0);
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

describe('R39: a test that keeps its traces, and the mark of a made-up sign-in', () => {
  const lance = { launch: vi.fn(async () => { throw new Error('lancee'); }) };
  const PLACES = Object.entries(PROGRAMMES).flatMap(([cli, p]) => p.connexion.map((f): [string, string] => [cli, f]));
  const jeton = faux('R39');
  let bac = '';
  beforeEach(() => {
    bac = path.join(home, 'bac');
    fs.mkdirSync(bac);
    lance.launch.mockClear();
    vi.stubEnv('E2E_REEL', '0');
  });
  /** Not started, and nothing said but whose sign-in it is. */
  const refuse = async (cli: string) => {
    const err = await launchSandboxed(lance as never, bac, {}).catch((e: Error) => e) as Error;
    expect(err.message).toContain(`la connexion de ${cli}`);
    expect(err.message).toContain('connexionInventee');
    for (let i = 0; i + 8 <= jeton.length; i++) expect(err.message).not.toContain(jeton.slice(i, i + 8));
    expect(err.message).not.toContain(bac);
    expect(lance.launch).not.toHaveBeenCalled();
  };
  it.each(PLACES)('%s, %s: started with the mark, not without', async (cli, f) => {
    ecrire(path.join(bac, f), connexionInventee({ tokens: { access_token: jeton } }));
    await expect(launchSandboxed(lance as never, bac, {})).rejects.toThrow('lancee');
    lance.launch.mockClear();
    ecrire(path.join(bac, f), JSON.stringify({ tokens: { access_token: jeton } }));
    await refuse(cli);
  });
  it('in another folder of the sandbox, as another account\'s: the same', async () => {
    const f = path.join(bac, '.claude-accounts', 'deux', '.credentials.json');
    ecrire(f, connexionInventee({ claudeAiOauth: { accessToken: jeton } }));
    expect(vraiCompteDans(bac)).toBe('');
    ecrire(f, JSON.stringify({ claudeAiOauth: { accessToken: jeton } }));
    await refuse('claude');
  });
  it.each<[string, () => string]>([
    ['a field that has it, beside a token that does not', () => JSON.stringify({ essai: MARQUE, tokens: { access_token: jeton } })],
    ['one token of two', () => JSON.stringify({ tokens: { access_token: `${jeton}-${MARQUE}`, refresh_token: jeton } })],
    ['a token of two in a list', () => JSON.stringify([`${jeton}-${MARQUE}`, jeton])],
    ['a mark that is cut', () => JSON.stringify({ tokens: { access_token: `${jeton}-${MARQUE.slice(0, -1)}` } })],
    ['a token where a plain word is expected', () => JSON.stringify({ auth_mode: jeton, tokens: { access_token: MARQUE } })],
    ['a file cut while it was written', () => connexionInventee({ tokens: { access_token: jeton } }).slice(0, -1)],
    ['a text that is not JSON', () => `${MARQUE} ${jeton}`],
    ['no value at all', () => '{}'],
    ['plain words alone', () => JSON.stringify({ auth_mode: 'chatgpt' })],
    ['an empty file', () => ''],
  ])('%s: not started', async (_quoi, texte) => {
    ecrire(path.join(bac, '.codex', 'auth.json'), texte());
    await refuse('codex');
  });
  it('a folder in its place: not started', async () => {
    fs.mkdirSync(path.join(bac, '.codex', 'auth.json'), { recursive: true });
    await refuse('codex');
  });
  it('a file nobody may read: not started', async () => {
    const f = path.join(bac, '.codex', 'auth.json');
    ecrire(f, connexionInventee({ tokens: { access_token: jeton } }));
    // Refused by the system for that file alone, whoever plays this test: root reads anything.
    const vrai = nodeFs.readFileSync as (...a: unknown[]) => unknown;
    const piege = vi.spyOn(nodeFs as unknown as Record<string, (...a: unknown[]) => unknown>, 'readFileSync').mockImplementation((...a: unknown[]) => {
      if (a[0] === f) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return vrai.apply(nodeFs, a);
    });
    try { await refuse('codex'); } finally { piege.mockRestore(); }
  });
  it.skipIf(process.platform === 'win32').each(['there', 'gone'])('a link out of the sandbox, to a file that is %s: not started, even marked', async (quoi) => {
    const dehors = path.join(home, 'dehors', 'auth.json');
    if (quoi === 'there') ecrire(dehors, connexionInventee({ tokens: { access_token: jeton } }));
    fs.mkdirSync(path.join(bac, '.codex'));
    fs.symlinkSync(dehors, path.join(bac, '.codex', 'auth.json'));
    await refuse('codex');
  });
  it('Claude Code\'s, handed to the app by a variable: the same', () => {
    expect(vraiCompteDans(bac, { CLAUDE_CODE_OAUTH_TOKEN: jeton })).toContain('la connexion de claude');
    expect(vraiCompteDans(bac, { CLAUDE_CODE_OAUTH_TOKEN: `${jeton}-${MARQUE}` })).toBe('');
    expect(vraiCompteDans(bac, { CLAUDE_CODE_OAUTH_TOKEN: '' })).toBe('');
  });
  it('a program that writes its made-up sign-in again keeps the mark', () => {
    const lu = JSON.parse(connexionInventee({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { access_token: jeton, refresh_token: 'un mot' }, last_refresh: '2026-12-25T18:00:00.000Z' }));
    expect([lu.auth_mode, lu.OPENAI_API_KEY, lu.last_refresh]).toEqual(['chatgpt', null, '2026-12-25T18:00:00.000Z']);
    ecrire(path.join(bac, '.codex', 'auth.json'), JSON.stringify({ tokens: lu.tokens, last_refresh: '2027-01-02T08:00:00.000Z', auth_mode: 'chatgpt' }, null, 2));
    expect(vraiCompteDans(bac)).toBe('');
  });
  it('a signed token keeps its three parts, and what it says', () => {
    const { t } = JSON.parse(connexionInventee({ t: 'ZW50ZXRl.Y29ycHM.c2ln' }));
    expect(t.split('.').slice(0, 2)).toEqual(['ZW50ZXRl', 'Y29ycHM']);
    expect(t.split('.')[2]).toMatch(/^[\w-]+$/);
    // A strict reader decodes the signature too: its length is one base64url can have.
    expect(t.split('.')[2].length % 4).toBe(0);
    expect(t).toContain(MARQUE);
  });
  it('nothing to mark: said when it is made, not when the app starts', () => expect(() => connexionInventee({ auth_mode: 'chatgpt' })).toThrow('MARQUE'));
  it('every test of ours that writes one makes it with the mark', () => {
    const E2E = path.resolve('e2e');
    const noms = [...new Set(PLACES.map(([, f]) => path.posix.basename(f)))];
    const ecrites = essaisDe(E2E).flatMap((f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('writeFileSync(') && noms.some((n) => l.includes(`'${n}'`))).map((l) => `${path.basename(f)}: ${l.trim()}`));
    expect(ecrites.filter((l) => !l.includes('connexionInventee(') && !l.includes('madeUpLogin()'))).toEqual([]);
    expect(ecrites.map((l) => l.split(':')[0]).sort()).toEqual(['codex-endpoint-no-connectors.spec.ts', 'codex-launch-reads.spec.ts']);
    expect(fs.readFileSync(path.join(E2E, 'codex-endpoint-no-connectors.spec.ts'), 'utf8')).toMatch(/function madeUpLogin\(\): string \{[^]*?return connexionInventee\(/);
  });
});

describe('R46: to know whose a sign-in is, nothing is opened outside the sandbox', () => {
  /** Whoever starts the test: a made-up folder where every sign-in and every setting is, and where opening anything fails. */
  let [moi, bac] = ['', ''];
  let ouverts: string[] = [];
  let pieges: { mockRestore: () => void }[] = [];
  const dehors = (f: unknown) => String(f).startsWith(moi + path.sep) || String(f) === moi;
  beforeEach(() => {
    [moi, bac, ouverts] = [path.join(home, 'moi'), path.join(home, 'bac'), []];
    fs.mkdirSync(bac);
    for (const f of Object.values(PROGRAMMES).flatMap((p) => [...p.connexion, ...p.reglages])) ecrire(path.join(moi, f), JSON.stringify({ token: faux(f) }));
    ecrire(path.join(moi, '.tars-private', 'settings-secrets.json'), JSON.stringify({ cle: faux('R46 Tars') }));
    vi.stubEnv('E2E_REEL', '0');
    vi.stubEnv('HOME', moi);
    vi.stubEnv('USERPROFILE', moi);
    vi.stubEnv('TARS_CLI_MATRIX_GROK_HOME', path.join(moi, '.grok'));
    vi.stubEnv('TARS_CLI_MATRIX_ANTIGRAVITY_HOME', path.join(moi, '.gemini'));
    const lui = { ...nodeOs.userInfo(), homedir: moi };
    pieges = [vi.spyOn(nodeOs, 'homedir').mockReturnValue(moi), vi.spyOn(nodeOs, 'userInfo').mockReturnValue(lui as never)];
    const f = nodeFs as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const nom of ['readFileSync', 'openSync', 'readdirSync', 'opendirSync', 'copyFileSync', 'cpSync', 'createReadStream', 'readFile', 'open', 'readdir']) {
      const vrai = f[nom];
      pieges.push(vi.spyOn(f, nom).mockImplementation((...a: unknown[]) => {
        if (dehors(a[0])) { ouverts.push(String(a[0])); throw new Error('opened outside the sandbox'); }
        return vrai.apply(nodeFs, a);
      }));
    }
  });
  afterEach(() => { for (const p of pieges) p.mockRestore(); });
  it('the trap holds: whoever opens it is seen', () => {
    expect(() => nodeFs.readFileSync(path.join(nodeOs.homedir(), '.codex', 'auth.json'))).toThrow('outside the sandbox');
    expect(ouverts).toHaveLength(1);
  });
  it.each<[string, () => string | undefined, string]>([
    ['no sign-in', () => undefined, ''],
    ['a made-up one', () => connexionInventee({ tokens: { access_token: 'un-mot' } }), ''],
    ['one without the mark', () => JSON.stringify({ tokens: { access_token: faux('R46 copie') } }), 'codex'],
  ])('%s in the sandbox', (_quoi, texte, dit) => {
    const connexion = texte();
    if (connexion) ecrire(path.join(bac, '.codex', 'auth.json'), connexion);
    ecrire(path.join(bac, '.qwen', 'settings.json'), JSON.stringify({ model: { name: 'm' } }));
    const compte = vraiCompteDans(bac, { ANTHROPIC_API_KEY: 'sk-ant-api03-e2e' });
    expect(ouverts).toEqual([]);
    if (dit) expect(compte).toContain(dit); else expect(compte).toBe('');
  });
  it.skipIf(process.platform === 'win32').each(['the file', 'its folder'])('a link to the real one, %s: refused without following it', (quoi) => {
    if (quoi === 'its folder') fs.symlinkSync(path.join(moi, '.codex'), path.join(bac, '.codex'));
    else { fs.mkdirSync(path.join(bac, '.codex')); fs.symlinkSync(path.join(moi, '.codex', 'auth.json'), path.join(bac, '.codex', 'auth.json')); }
    expect(vraiCompteDans(bac)).toContain('codex');
    expect(ouverts).toEqual([]);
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

describe('R41: a launcher that was killed', () => {
  const MODULE = pathToFileURL(path.resolve('e2e', 'qa-matrice', 'rien-de-garde.mjs')).href;
  /** A launcher that opens this folder, keeps a file in it, leaves a sandbox, and is killed before it reads anything again. */
  const tuer = (dossier: string, bac: string) => {
    ecrire(path.join(bac, '.tars-private', 'api-token'), faux('R41 bac'));
    const code = `import fs from 'node:fs'; import path from 'node:path'; import { noterBac, ouvrirEssai, tenirOuverts } from ${JSON.stringify(MODULE)};
      const d = ${JSON.stringify(dossier)};
      tenirOuverts([d], ${JSON.stringify(home)}); ouvrirEssai(d); noterBac(${JSON.stringify(bac)}, [d]);
      fs.writeFileSync(path.join(d, 'app.log'), 'un texte que personne n a relu');
      process.kill(process.pid, 'SIGKILL');`;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    expect(r.status, r.stderr).not.toBe(0);
    expect(fs.readdirSync(dossier)).toContain('app.log');
  };
  // A sandbox is straight in the temporary folder.
  const bacs: string[] = [];
  const nouveauBac = () => { const b = fs.mkdtempSync(path.join(os.tmpdir(), 'bac-r41-')); bacs.push(b); return b; };
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => { vi.restoreAllMocks(); for (const b of bacs.splice(0)) fs.rmSync(b, { recursive: true, force: true }); });

  it('the next start empties its folder, says why, and removes its sandbox and not what a link there leads to', () => {
    const [bac, compte] = [nouveauBac(), path.join(home, 'compte.txt')];
    ecrire(compte, 'la connexion de quelqu un');
    if (process.platform !== 'win32') fs.symlinkSync(compte, path.join(bac, 'lien'));
    tuer(run, bac);
    reprendreLesArrets(home);
    expect(fs.readdirSync(run)).toEqual([A_RELIRE]);
    expect(refusDe(run)).toContain('lanceur');
    expect(fs.existsSync(bac)).toBe(false);
    expect(fs.readFileSync(compte, 'utf8')).toBe('la connexion de quelqu un');
    // Once: what someone puts there afterwards is no longer that run's.
    ecrire(path.join(run, 'note.txt'), 'plus tard');
    reprendreLesArrets(home);
    expect(fs.readdirSync(run).sort()).toEqual([A_RELIRE, 'note.txt']);
  });
  it('a run that is still going is left alone, and so is the one that holds it, until it ends', () => {
    tuer(run, nouveauBac());
    const dedans = path.join(run, 'live');
    const lacher = tenirOuverts([dedans], home);
    ouvrirEssai(dedans);
    ecrire(path.join(dedans, 'app.log'), 'en cours');
    reprendreLesArrets(home);
    expect(fs.readdirSync(run).sort()).toEqual([A_RELIRE, 'app.log', 'live']);
    expect(fs.readdirSync(dedans).sort()).toEqual([A_RELIRE, 'app.log']);
    lacher();
    reprendreLesArrets(home);
    expect(fs.readdirSync(run)).toEqual([A_RELIRE]);
  });
  it('one inside a run that goes on: it alone is emptied, and the other is refused for it', () => {
    ouvrirEssai(run);
    const lacher = tenirOuverts([run], home);
    ecrire(path.join(run, 'regles.json'), '{}');
    const [dedans, bac] = [path.join(run, 'live'), nouveauBac()];
    tuer(dedans, bac);
    reprendreLesArrets(home);
    expect(fs.existsSync(bac)).toBe(false);
    expect(fs.readdirSync(dedans)).toEqual([A_RELIRE]);
    expect(fs.existsSync(path.join(run, 'regles.json'))).toBe(true);
    expect(() => fermerEssai(run)).toThrow('lanceur');
    lacher();
  });
  it('two, one inside the other: the sandboxes of both go', () => {
    const [un, deux] = [nouveauBac(), nouveauBac()];
    tuer(run, un);
    tuer(path.join(run, 'live'), deux);
    reprendreLesArrets(home);
    expect([un, deux].filter((b) => fs.existsSync(b))).toEqual([]);
    expect(fs.readdirSync(run)).toEqual([A_RELIRE]);
  });
  it.each(['a folder', 'a link'])('%s without the proof where its folder was: nothing in it moves', (quoi) => {
    tuer(run, nouveauBac());
    fs.rmSync(run, { recursive: true });
    const d = chezQuelquUn(quoi === 'a link' ? 'Pictures' : 'run');
    if (quoi === 'a link') fs.symlinkSync(d, run, process.platform === 'win32' ? 'junction' : 'dir');
    reprendreLesArrets(home);
    intact(d);
  });
  it('the machine started again since: its number, given to another process, does not keep it', () => {
    ouvrirEssai(run);
    ecrire(path.join(run, 'app.log'), 'x');
    tenirOuverts([run], home);
    const fiches = path.join(home, 'test-results', 'essais-ouverts');
    const [fiche] = fs.readdirSync(fiches);
    fs.renameSync(path.join(fiches, fiche), path.join(fiches, `${process.pid}-1000.json`));
    reprendreLesArrets(home);
    expect(fs.readdirSync(run)).toEqual([A_RELIRE]);
  });
  it('under the real runner', () => {
    expect(lancer('lanceur-tue').code).not.toBe(0);
    expect(fs.readdirSync(run, { recursive: true, encoding: 'utf8' }).map((f) => path.basename(f))).toContain('garde.txt');
    expect(fs.existsSync(path.join(home, 'bac'))).toBe(true);
    // Whoever starts next may have another temporary folder than the one that was killed.
    reprendreLesArrets(home);
    expect(fs.readdirSync(run)).toEqual([A_RELIRE]);
    expect(fs.existsSync(path.join(home, 'bac'))).toBe(false);
    expect(fs.readFileSync(path.join(home, 'compte-lie.txt'), 'utf8')).toBe('la connexion de quelqu un');
  }, 60_000);
  it('by hand: the reading that was killed is finished by the next one', () => {
    const bac = path.join(home, 'bac');
    fs.mkdirSync(bac);
    autour(run, bac, `require('fs').writeFileSync(${JSON.stringify(path.join(run, 'app.log'))}, 'x'); process.kill(process.ppid, 'SIGKILL')`);
    expect(autour(path.join(home, 'autre'), bac, '0').code).toBe(0);
    expect(fs.readdirSync(run)).toEqual([A_RELIRE]);
    expect(fs.existsSync(bac)).toBe(true);
  });
  it('a run in the very folder the killed one had: its sandbox goes before Playwright clears the folder', () => {
    const laisse = path.join(home, 'laisse');
    fs.mkdirSync(laisse);
    expect(lancer('lanceur-tue', { ESSAI_BAC: laisse }).code).not.toBe(0);
    const { code, dit } = lancer('sain');
    expect(code, dit).toBe(0);
    expect(fs.existsSync(laisse)).toBe(false);
  }, 60_000);
});

describe('R42: the command of a real run', () => {
  const ARGS = ['test', '--config', 'x-court9x7', 'e2e/codex-real.live.spec.ts:36', '--grep=court9x7', '-gcourt9x7', '--reporter=list', '--headed', 'court9x7'];
  it('keeps the names of its options and its tests, and no value', () => {
    vi.stubEnv('E2E_REEL', '1');
    vi.stubEnv('E2E_LIVE', '1');
    vi.stubEnv('DOROTHY_DEV_URL', 'http://moi:court9x7@127.0.0.1:3100');
    fs.mkdirSync(run);
    writeCommand(run, ARGS);
    const dit = fs.readFileSync(path.join(run, 'command.txt'), 'utf8');
    expect(dit).not.toContain('court9x7');
    expect(dit).toContain('E2E_LIVE=1 DOROTHY_DEV_URL=<value> npx playwright test --config <value> e2e/codex-real.live.spec.ts:36 --grep=<value> -g<value> --reporter=<value> --headed <value>');
  });
  it('of any other run is as it was typed', () => {
    vi.stubEnv('E2E_REEL', '0');
    fs.mkdirSync(run);
    writeCommand(run, ARGS);
    expect(fs.readFileSync(path.join(run, 'command.txt'), 'utf8')).toContain(`npx playwright ${ARGS.join(' ')}`);
  });
});

describe('R43: only a folder a test read in full is judged', () => {
  const lire = (d: string) => spawnSync(process.execPath, [path.resolve('e2e', 'matrix-real.mjs'), '--read', d], { encoding: 'utf8' });
  const refuse = (d: string) => {
    expect(refusDe(d)).toContain('ESSAI REFUSE');
    const { status, stdout, stderr } = lire(d);
    expect(status).toBe(1);
    expect(stderr).toContain('ESSAI REFUSE');
    expect(stdout).toBe('');
  };
  beforeEach(() => { fs.mkdirSync(run); });
  it('one that no test opened', () => {
    ecrire(path.join(run, 'matrix.json'), '[]');
    refuse(run);
    expect(fs.readdirSync(run)).toEqual(['matrix.json']);
  });
  it('one whose witness was removed', () => {
    ouvrirEssai(run);
    ecrire(path.join(run, 'matrix.json'), '[]');
    fs.rmSync(path.join(run, A_RELIRE));
    refuse(run);
  });
  it('one with a mark that is not a test\'s', () => {
    ecrire(path.join(run, RELU_EN_ENTIER), 'relu, promis\n');
    ecrire(path.join(run, 'matrix.json'), '[]');
    refuse(run);
  });
  it('one that is not there: said, not thrown', () => refuse(path.join(home, 'nulle-part')));
  it('one that was read in full is judged', () => {
    ouvrirEssai(run);
    ecrire(path.join(run, 'matrix.json'), '[]');
    fermerEssai(run);
    expect(refusDe(run)).toBe('');
    const { stdout, stderr } = lire(run);
    expect(stderr).not.toContain('REFUSE');
    expect(stdout).not.toBe('');
  });
});

it('R44: an ordinary run counts each real test it leaves aside as skipped, by name', () => {
  const r = spawnSync(process.execPath, [path.resolve('node_modules', '@playwright', 'test', 'cli.js'), 'test', '--list', '--reporter=json', 'e2e/real-account-tests.spec.ts'], {
    encoding: 'utf8', cwd: path.resolve('.'), env: { ...process.env, E2E_REEL: '', E2E_MATRIX: '', TARS_CLI_MATRIX_LIVE: '', TARS_HERMES_LIVE_URL: '', E2E_RUN_DIR: run },
  });
  type Suite = { suites?: Suite[]; specs?: { title: string; tests: { expectedStatus: string }[] }[] };
  const specs = (s: Suite): NonNullable<Suite['specs']> => [...(s.specs ?? []), ...(s.suites ?? []).flatMap(specs)];
  const dits = specs(JSON.parse(r.stdout) as Suite).filter((s) => s.title.includes('real account'));
  const attendus = laissesDeCote(['test'], essaisDe(path.resolve('e2e')));
  expect(attendus.length).toBeGreaterThan(3);
  expect(dits.map((s) => s.title.split(':')[0]).sort()).toEqual([...attendus].sort());
  expect(dits.flatMap((s) => s.tests.map((t) => t.expectedStatus)).filter((e) => e !== 'skipped')).toEqual([]);
}, 60_000);

it('R45: the name of an error is hidden as its message is', () => {
  const jeton = faux('R45');
  vi.stubEnv('E2E_R45_KEY', jeton);
  const err = Object.assign(new Error('refuse'), { name: `Erreur ${jeton}` });
  expect(erreurMasquee(err).name).toBe('Erreur <secret>');
  expect(erreurMasquee(new TypeError('x')).name).toBe('TypeError');
});
