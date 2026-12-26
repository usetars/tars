/**
 * What a run with real programs leaves behind (e2e/qa-matrice/rien-de-garde.mjs): never a token, whatever the program.
 * Every value here is made up. Written before the code: every way a run can still leave one.
 *
 *  R1. A value of one of the eight programs' sign-ins is in a file the run keeps, and the run passes.
 *  R2. The value is cut by a line's end: a terminal's own lines, a frame around them, colours, or `\n` written in JSON.
 *  R3. The sign-in is renewed during the run: only the first value, or the last, is looked for, and not the one between.
 *  R4. The value is in a file's name, or a folder's; and the refusal then says it.
 *  R5. The value is in an error: its message, its stack, its cause, or what Playwright writes of it after the test.
 *  R6. The value is in a compressed file, which no search of the text sees.
 *  R7. A file cannot be read, and passes for a clean one; or reading it never ends (a pipe).
 *  R8. A picture, a video or a trace is kept: nothing can be searched in one. Or it is, under the name of a text.
 *  R9. The value is written otherwise: base64, wherever it starts in it, hexadecimal, UTF-16, percent, `\u002f`.
 * R10. A token nobody taught the bench is kept: it has the form its issuer gives it, whole or cut.
 * R11. A program shows only the beginning of a token, long enough to matter.
 *      Or only the end of one, a screen being cut to its last lines before anything is hidden in it.
 * R12. The file is a link: the sign-in it leads to is read, or worse, removed.
 * R13. A sign-in file is kept under its own name, whatever it holds.
 * R14. The refusal says the value, its line, or a part of either.
 * R15. A program joins the matrix without saying where its sign-in is, and is played all the same.
 * R16. A clean run is refused, or one of its files is changed, for what is no token.
 * R17. The run is stopped before its files were read again, and `--read` judges it as any other.
 * R18. The run is refused and Playwright still ends green; or the HTML report keeps what the folder lost.
 * R19. The sandbox of a run that was killed stays in the temporary folder, with the keys it was given; or it goes, and with it
 *      the only place that still knew them, before the files were compared.
 * R20. The sign-in of a program is there and cannot be read: nothing was compared, and the run passes.
 * R21. A sign-in read while the program is writing it teaches its field names as secrets, and hides the whole run.
 * R22. Another bench, which does not go through Playwright, is not held to the rule (relire.mjs); or, given the wrong folder, the
 *      rule removes files that are no run's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import {
  A_RELIRE, PROGRAMMES, RELU_EN_ENTIER, apprendreSecrets, erreurMasquee, fermerEssai, masquer, ouvrirEssai, programmeDe, redactSecrets, refusDe, relire, surveiller,
} from '../e2e/qa-matrice/rien-de-garde.mjs';
import { CLI_DEF, demarrables, loadMatrice } from '../e2e/qa-matrice/matrix-live';
import { ecranGarde, writeDiagnostics } from '../e2e/qa-matrice/matrix-run';

/** A made-up value, always the same for a name, of a token's length: what the module learns stays learned. */
const faux = (nom: string, longueur = 48) => createHash('sha512').update(nom).digest('base64url').replace(/[-_]/g, 'x').slice(0, longueur);
const serre = (s: string) => s.replace(/[^A-Za-z0-9]/g, '');
const attendre = async (vrai: () => boolean) => { for (let i = 0; i < 200 && !vrai(); i++) await new Promise((r) => setTimeout(r, 10)); };

let home = '';
let run = '';
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'rien-'));
  run = path.join(home, 'run');
  ouvrirEssai(run);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

const ecrire = (f: string, v: string | Buffer) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, v); };
const garde = (nom: string, v: string | Buffer) => ecrire(path.join(run, nom), v);
const apprendre = (valeur: string, fichier = '.codex/auth.json') => { ecrire(path.join(home, fichier), JSON.stringify({ tokens: { access_token: valeur } })); apprendreSecrets(home); };

/** The run is refused for this one file, which is gone, and nothing said holds the value or a piece of it (R14). */
const refuse = (nom: string, valeur: string) => {
  garde('temoin.txt', 'rien a cacher ici');
  const { refus } = relire(run);
  expect(refus).toHaveLength(1);
  expect(fs.existsSync(path.join(run, nom))).toBe(false);
  expect(fs.readFileSync(path.join(run, 'temoin.txt'), 'utf8')).toBe('rien a cacher ici');
  const dit = serre(JSON.stringify(refus) + refusDe(run));
  for (let i = 0; i + 10 <= serre(valeur).length; i++) expect(dit).not.toContain(serre(valeur).slice(i, i + 10));
  return refus[0];
};

const TOUS = Object.keys(PROGRAMMES);

describe('R15: one table for the programs of the matrix', () => {
  it('has them all, and each says where its sign-in is', () => {
    // omp is in the matrix and has no provider in Tars yet: said not played, and never started.
    expect(TOUS.sort()).toEqual(demarrables(loadMatrice()).map((c) => c.cli).sort());
    expect(loadMatrice().clis.map((c) => c.cli).filter((c) => !TOUS.includes(c))).toEqual(['omp']);
    expect(TOUS.sort()).toEqual(Object.keys(CLI_DEF).sort());
    expect(TOUS).toHaveLength(8);
    for (const cli of TOUS) expect(programmeDe(cli).connexion.length, cli).toBeGreaterThan(0);
  });
  it('a program that is not in it is not played', () => expect(() => programmeDe('nouvelle-cli')).toThrow('nouvelle-cli'));
});

describe('R1: the sign-in of each program', () => {
  const fichiers = TOUS.flatMap((cli) => PROGRAMMES[cli].connexion.map((f) => [cli, f] as const));
  it.each(fichiers)('%s, %s', (cli, fichier) => {
    const valeur = faux(`R1 ${cli} ${fichier}`);
    ecrire(path.join(home, fichier), JSON.stringify({ compte: { access_token: valeur, type: 'oauth' } }));
    garde('avant.log', `un essai\nBearer ${valeur}\n`);
    apprendreSecrets(home);
    refuse('avant.log', valeur);
  });
  it.each(TOUS.flatMap((cli) => PROGRAMMES[cli].reglages.map((f) => [cli, f] as const)))('%s, a key in its settings, %s', (cli, fichier) => {
    const valeur = faux(`R1 reglages ${cli} ${fichier}`);
    const texte = fichier.endsWith('.env') ? `UN_FOURNISSEUR_API_KEY=${valeur}\n`
      : fichier.endsWith('.toml') ? `[model_providers.x]\nexperimental_bearer_token = "${valeur}"\n` : JSON.stringify({ provider: { x: { options: { apiKey: valeur } } } });
    ecrire(path.join(home, fichier), texte);
    garde('avant.log', valeur);
    apprendreSecrets(home);
    refuse('avant.log', valeur);
  });
  it.each(TOUS.filter((cli) => PROGRAMMES[cli].compte))('%s, in the folder of the account it is lent', (cli) => {
    const { env, dossier } = PROGRAMMES[cli].compte!;
    const valeur = faux(`R1 compte ${cli}`);
    vi.stubEnv(env, path.join(home, 'prete'));
    ecrire(path.join(home, 'prete', path.relative(dossier, PROGRAMMES[cli].connexion[0])), JSON.stringify({ access_token: valeur }));
    garde('avant.log', valeur);
    apprendreSecrets();
    refuse('avant.log', valeur);
  });
  it.each(['TARS_CLI_MATRIX_CLAUDE_TOKEN', 'TARS_CLI_MATRIX_ENDPOINT_KEY', 'TARS_TESTS_KEY_7', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY'])('the variable %s', (nom) => {
    const valeur = faux(`R1 variable ${nom}`);
    vi.stubEnv(nom, valeur);
    garde('avant.log', valeur);
    refuse('avant.log', valeur);
  });
  it('what Tars keeps for itself in the sandbox', () => {
    const [cle, jeton] = [faux('R1 cle de Tars'), faux('R1 jeton de Tars')];
    ecrire(path.join(home, '.tars-private', 'settings-secrets.json'), JSON.stringify({ endpointKeys: { ep: cle } }));
    ecrire(path.join(home, '.tars-private', 'api-token'), `${jeton}\n`);
    apprendreSecrets(home);
    garde('a.txt', cle);
    garde('b.txt', jeton);
    expect(relire(run).refus.map((r) => r.nom).sort()).toEqual(['a.txt', 'b.txt']);
  });
});

describe('R2: cut by a line\'s end', () => {
  const coupe = (v: string, par: string) => `${v.slice(0, 15)}${par}${v.slice(15, 31)}${par}${v.slice(31)}`;
  it.each([
    ['a line', '\n'], ['a line of Windows', '\r\n'], ['spaces', '   \n    '], ['a frame', ' │\n│ '], ['colours', '\x1b[0m\n\x1b[38;5;12m'],
    ['a line written in JSON', '\\n'], ['a line and colours in JSON', '\\u001b[0m\\r\\n\\u001b[1m'], ['JSON in JSON', '\\\\n'],
  ])('%s', (quoi, par) => {
    const valeur = faux(`R2 ${quoi}`);
    apprendre(valeur);
    garde('ecran.txt', `| une boite |\n${coupe(valeur, par)}\nla suite`);
    refuse('ecran.txt', valeur);
  });
});

describe('R2, R11: a terminal\'s screen, before it is made one line and shortened', () => {
  const ecranDe = (brut: string) => {
    const api = { get: async () => ({ status: 'idle', output: [brut] }), type: async () => undefined, screen: async () => brut.replace(/\s+/g, ' ') } as unknown as Parameters<typeof ecranGarde>[0];
    return { api, garde: async () => { await writeDiagnostics({ outputPath: () => run } as unknown as Parameters<typeof writeDiagnostics>[0], home, api, ['a']); return fs.readFileSync(path.join(run, 'screens.txt'), 'utf8'); } };
  };
  it.each(['known', 'known by its form only'])('a token cut by a line\'s end, %s', async (quoi) => {
    const jeton = `sk-ant-oat01-${faux(`ecran ${quoi}`, 60)}`;
    if (quoi === 'known') apprendre(jeton);
    const texte = await ecranDe(`bonjour\n${jeton.slice(0, 18)}\n${jeton.slice(18, 36)}\n${jeton.slice(36)}\n`).garde();
    expect(texte).toContain('## a : status idle');
    expect(texte).toContain('non garde');
    expect(serre(texte)).not.toContain(serre(jeton.slice(36)));
  });
  it('a token the shortening would cut is hidden first, and the rest of the screen is kept', async () => {
    const jeton = `sk-ant-oat01-${faux('ecran raccourci', 60)}`;
    const texte = await ecranDe(`${jeton}${' fin'.repeat(1_995)}`).garde();
    expect(texte).toContain('fin fin');
    expect(texte).not.toContain(jeton.slice(-8));
  });
});

describe('R3: renewed during the run', () => {
  it('the first, the one between and the last are all looked for', async () => {
    const [un, deux, trois] = ['un', 'deux', 'trois'].map((n) => faux(`R3 ${n}`));
    const poser = (v: string) => ecrire(path.join(home, '.grok', 'auth.json'), JSON.stringify({ access_token: v }));
    poser(un);
    const finir = surveiller(home, 5);
    poser(deux);
    await attendre(() => redactSecrets(deux) !== deux);
    poser(trois);
    finir();
    for (const [nom, v] of [['un.txt', un], ['deux.txt', deux], ['trois.txt', trois]]) garde(nom, v);
    expect(relire(run).refus.map((r) => r.nom).sort()).toEqual(['deux.txt', 'trois.txt', 'un.txt']);
  });
});

describe('R4: in a name', () => {
  it('of a file', () => {
    const valeur = faux('R4 fichier', 40);
    apprendre(valeur);
    garde(`session-${valeur}.jsonl`, '{}');
    refuse(`session-${valeur}.jsonl`, valeur);
  });
  it('of a folder: all of it goes', () => {
    const valeur = faux('R4 dossier', 40);
    apprendre(valeur);
    garde(path.join(`compte-${valeur}`, 'sain.txt'), 'rien');
    refuse(`compte-${valeur}`, valeur);
  });
  it('cut by the folders of its path', () => {
    const valeur = faux('R4 chemin', 40);
    apprendre(valeur);
    garde(path.join(valeur.slice(0, 20), `${valeur.slice(20)}.txt`), 'rien');
    refuse(path.join(valeur.slice(0, 20), `${valeur.slice(20)}.txt`), valeur);
  });
});

describe('R5: in an error', () => {
  it('its message, its stack, its cause and what it carries', () => {
    const valeur = faux('R5');
    apprendre(valeur);
    const err = Object.assign(new Error(`401 pour ${valeur}`, { cause: new Error(valeur) }), { reponse: { entete: valeur } });
    const sue = erreurMasquee(err);
    expect(sue).toBeInstanceOf(Error);
    expect(sue.message).toBe('401 pour <secret>');
    expect(sue.stack).toContain('rien-de-garde.test');
    expect(`${sue.message}${sue.stack}${JSON.stringify(sue)}${String(sue.cause)}`).not.toContain(valeur);
    expect(erreurMasquee(valeur).message).toBe('<secret>');
  });
});

describe('R6, R8: what no search can read is not kept, even clean', () => {
  const png = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.alloc(40)]);
  const valeur = faux('R6');
  it.each([
    ['gzip', 'app.log.gz', zlib.gzipSync(valeur)], ['gzip named as a text', 'app.log', zlib.gzipSync('rien')], ['brotli', 'app.br', zlib.brotliCompressSync(Buffer.from(valeur.repeat(9)))],
    ['a trace', 'trace.zip', Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.alloc(30), Buffer.from(valeur)])],
    ['a picture', 'ecran.png', png], ['a picture named as a text', 'ecran.txt', png], ['a JPEG', 'a.jpg', Buffer.from('ffd8ffe000104a464946', 'hex')],
    ['a video', 'video.webm', Buffer.from('1a45dfa39f4286810142f7', 'hex')], ['a database', 'kilo.db', Buffer.from('SQLite format 3\0suite')],
    ['a picture in base64', 'session.jsonl', `{"image":"data:image/png;base64,${png.toString('base64')}"}`],
    ['an archive in base64', 'session.jsonl', `{"trace":"${zlib.gzipSync(valeur.repeat(3)).toString('base64')}"}`],
  ])('%s', (_quoi, nom, octets) => { apprendre(valeur); garde(nom, octets); refuse(nom, valeur); });
});

describe('R7: a file that cannot be read', () => {
  // The reader gives up on any error: root, which reads everything, has the pipe and the bytes that are no text above.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('closed to its reader', () => {
    garde('ferme.txt', 'x');
    fs.chmodSync(path.join(run, 'ferme.txt'), 0);
    expect(refuse('ferme.txt', faux('R7')).pourquoi).toContain('illisible');
  });
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('in a folder that is closed', () => {
    garde(path.join('dossier', 'x.txt'), 'x');
    fs.chmodSync(path.join(run, 'dossier'), 0);
    refuse('dossier', faux('R7'));
  });
  it('that cannot be removed: it is said, and the run stays refused', () => {
    const valeur = faux('R7 reste');
    apprendre(valeur);
    garde('verrou.txt', valeur);
    const { refus } = relire(run, () => { throw new Error(`EPERM ${valeur}`); });
    expect(refus).toEqual([expect.objectContaining({ nom: 'verrou.txt', reste: true })]);
    expect(refusDe(run)).toContain('A EFFACER A LA MAIN');
    expect(refusDe(run)).not.toContain(valeur);
  });
  it.skipIf(process.platform === 'win32')('a pipe, which would never end', () => {
    expect(spawnSync('mkfifo', [path.join(run, 'tube')]).status).toBe(0);
    refuse('tube', faux('R7'));
  });
});

describe('R9: written otherwise', () => {
  const valeur = `${faux('R9 a', 20)}/${faux('R9 b', 20)}+${faux('R9 c', 12)}`;
  it.each([
    ['base64', Buffer.from(valeur).toString('base64')], ['base64, one byte later', Buffer.from(`:${valeur}:`).toString('base64')],
    ['base64, two bytes later', Buffer.from(`u:${valeur}`).toString('base64')], ['base64 of an address', Buffer.from(`moi:${valeur}`).toString('base64url')],
    ['hexadecimal', Buffer.from(valeur).toString('hex')], ['hexadecimal in capitals', Buffer.from(valeur).toString('hex').toUpperCase()],
    ['percent', encodeURIComponent(valeur)], ['JSON', valeur.replace('/', '\\/').replace('+', '\\u002b')], ['JSON, all of it', valeur.replace('/', '\\u002F')],
  ])('%s', (_quoi, texte) => {
    apprendre(valeur);
    garde('x.txt', `avant "${texte}" apres`);
    refuse('x.txt', valeur);
  });
  it.each([['with its mark', '\ufeff'], ['without', '']])('UTF-16, %s', (_quoi, marque) => {
    apprendre(valeur);
    garde('x.txt', Buffer.from(`${marque}avant ${valeur} apres`, 'utf16le'));
    refuse('x.txt', valeur);
  });
});

/** The forms the issuers of the eight programs give their tokens. */
const FORMES: [string, string][] = [
  ['Claude, access', `sk-ant-oat01-${faux('F1', 60)}`], ['Claude, refresh', `sk-ant-ort01-${faux('F2', 60)}`], ['Claude, key', `sk-ant-api03-${faux('F3', 60)}`],
  ['Codex, access', `eyJ${faux('F4', 30)}.eyJ${faux('F5', 40)}.${faux('F6', 40)}`], ['Codex, refresh', `rt_${faux('F7', 60)}`], ['OpenAI, key', `sk-proj-${faux('F8', 60)}`],
  ['a provider of Qwen Code, OpenCode, Kilo or Pi', `sk-${createHash('md5').update('F9').digest('hex')}`], ['OpenRouter', `sk-or-v1-${createHash('sha256').update('F10').digest('hex')}`],
  ['Grok', `xai-${faux('F11', 60)}`], ['Antigravity, access', `ya29.${faux('F12', 60)}`], ['Antigravity, refresh', `1//0${faux('F13', 60)}`], ['Google, key', `AIza${faux('F14', 35)}`],
  ['GitHub', `gho_${faux('F15', 36)}`],
];
describe('R10: by its form, when nobody taught it', () => {
  it.each(FORMES)('%s', (_quoi, jeton) => {
    garde('x.txt', `{"x":"${jeton}"}`);
    refuse('x.txt', jeton);
    expect(redactSecrets(`"${jeton}"`)).toBe('"<secret>"');
  });
  it.each(FORMES)('%s, cut by a line\'s end', (_quoi, jeton) => {
    garde('x.txt', `ecran\n│ ${jeton.slice(0, 18)} │\n│ ${jeton.slice(18, 36)} │\n│ ${jeton.slice(36)} │\n`);
    refuse('x.txt', jeton);
  });
  it.each(FORMES)('%s, in base64', (_quoi, jeton) => {
    garde('x.txt', Buffer.from(`{"x":"${jeton}"}`).toString('base64'));
    refuse('x.txt', jeton);
  });
});

it('R11: the beginning of a token, or its middle, is a token', () => {
  const valeur = faux('R11', 80);
  apprendre(valeur);
  garde('debut.txt', `jeton : ${valeur.slice(0, 40)}...`);
  garde('milieu.txt', `...${valeur.slice(21, 61)}...`);
  garde('court.txt', `jeton : ${valeur.slice(0, 6)}...`);
  expect(relire(run).refus.map((r) => r.nom).sort()).toEqual(['debut.txt', 'milieu.txt']);
});

describe('R12: a link', () => {
  it.each(['auth.json', 'lien.txt'])('%s is removed, and what it leads to is left alone', (nom) => {
    const cible = path.join(home, 'connexion-du-compte');
    ecrire(cible, 'la connexion de quelqu un');
    fs.symlinkSync(cible, path.join(run, nom));
    refuse(nom, faux('R12'));
    expect(fs.readFileSync(cible, 'utf8')).toBe('la connexion de quelqu un');
  });
  it('to a folder: nothing is read or removed behind it', () => {
    ecrire(path.join(home, 'compte', 'a.txt'), 'x');
    fs.symlinkSync(path.join(home, 'compte'), path.join(run, 'dossier'), 'dir');
    refuse('dossier', faux('R12'));
    expect(fs.readdirSync(path.join(home, 'compte'))).toEqual(['a.txt']);
  });
});

it.each([...new Set(TOUS.flatMap((cli) => PROGRAMMES[cli].connexion.map((f) => path.basename(f))))])('R13: %s is not kept, whatever it holds', (nom) => {
  garde(path.join('x', nom), '{}');
  refuse(path.join('x', nom), faux('R13'));
});

describe('R16: a clean run', () => {
  // Built here, so that no search of the repository takes this file for one that holds a token.
  const propres: Record<string, string> = {
    'session-1.jsonl': `${JSON.stringify({ id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', sha: createHash('sha256').update('x').digest('hex'), encrypted: faux('gAAAA', 80), texte: 'const x = 1\n//--------------------------- 2\n//03-une-longue-remarque' })}\n`,
    'screens.txt': '│ task-list-of-the-matrix-line-4-agent-1 │\n│ risk-assessment-for-2026-12-25-run │\n\x1b[1mdisk-\nusage-of-the-sandbox-2026-12-25\x1b[0m',
    'matrix.md': '| 1 | délégué | vert | <secret> | sk-ant-... |\nBearer <secret>\nCLAUDE_MGR_API_TOKEN, access_token',
    'agents.json': JSON.stringify({ agents: [{ id: 'mx-qwen-code-lead', project: '/tmp/dorothy-e2e-matrix-live-1/projects/qwen-code', endpointId: '<secret>' }] }),
    'codex-config.toml': 'cli_auth_credentials_store = "ephemeral"\nbearer_token_env_var = "CLAUDE_MGR_API_TOKEN"\n',
    'vide.txt': '',
  };
  beforeEach(() => {
    // What the programs' own settings hold in the sandbox, and is no secret.
    ecrire(path.join(home, '.qwen', 'settings.json'), JSON.stringify({ mcpServers: { tars: { env: { CLAUDE_AGENT_ID: 'mx-qwen-code-lead', CLAUDE_PROJECT_PATH: '/tmp/dorothy-e2e-matrix-live-1/projects/qwen-code' } } }, modelProviders: { openai: [{ envKey: 'CLAUDE_MGR_API_TOKEN' }] } }));
    ecrire(path.join(home, '.codex', 'config.toml'), 'cli_auth_credentials_store = "ephemeral"\n[mcp_servers.tars]\nbearer_token_env_var = "CLAUDE_MGR_API_TOKEN"\n');
    ecrire(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ provider: { x: { options: { apiKey: '{env:CLAUDE_MGR_API_TOKEN}' } } } }));
    apprendreSecrets(home);
    for (const [nom, texte] of Object.entries(propres)) garde(nom, texte);
  });
  it('passes, and each of its files stays as it was', () => {
    ouvrirEssai(run);
    expect(relire(run).refus).toEqual([]);
    expect(relire(run).refus).toEqual([]);
    expect(() => fermerEssai(run)).not.toThrow();
    expect(fs.readdirSync(run).sort()).toEqual([...Object.keys(propres), RELU_EN_ENTIER].sort());
    for (const [nom, texte] of Object.entries(propres)) expect(fs.readFileSync(path.join(run, nom), 'utf8'), nom).toBe(texte);
    expect(refusDe(run)).toBe('');
  });
  it('and nothing of it is hidden', () => expect(masquer(propres)).toEqual(propres));
});

describe('R17: read again, or not judged', () => {
  const lire = (...dossiers: string[]) => spawnSync(process.execPath, [path.resolve('e2e', 'matrix-real.mjs'), '--read', ...dossiers], { encoding: 'utf8' });
  it('a run that opened and never closed is refused', () => {
    ouvrirEssai(run);
    garde('matrix.json', '[]');
    expect(refusDe(run)).toContain('relu');
    const { status, stdout, stderr } = lire(run);
    expect(status).toBe(1);
    expect(`${stdout}${stderr}`).toContain('REFUSE');
    expect(stdout).not.toContain('matrice 2.1.1');
  });
  it('a refusal stays one, when the file that caused it is gone', () => {
    const valeur = faux('R17');
    apprendre(valeur);
    ouvrirEssai(run);
    garde('x.txt', valeur);
    expect(relire(run).refus).toHaveLength(1);
    expect(relire(run).refus).toEqual([]);
    expect(() => fermerEssai(run)).toThrow('x.txt');
    expect(refusDe(path.dirname(run))).toContain('x.txt');
    expect(fs.readFileSync(path.join(run, A_RELIRE), 'utf8')).not.toContain(valeur);
  });
});

describe('R5, R18, R19: under the real runner', () => {
  const FIXTURE = path.resolve('__tests__', 'fixtures', 'matrice', 'essai-reel');
  const valeur = faux('R18');
  const lancer = (cas: string, env: Record<string, string> = {}, ...args: string[]) => {
    ecrire(path.join(home, 'bac', '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: valeur } }));
    ecrire(path.join(home, 'valeur.txt'), valeur);
    const r = spawnSync(process.execPath, [path.resolve('node_modules', '@playwright', 'test', 'cli.js'), 'test', '-c', path.join(FIXTURE, 'playwright.config.ts'), ...args], {
      encoding: 'utf8', cwd: path.resolve('.'), env: { ...process.env, E2E_REEL: '1', ESSAI_CAS: cas, ESSAI_BAC: path.join(home, 'bac'), ESSAI_VALEUR_DANS: path.join(home, 'valeur.txt'), ESSAI_SORTIE: run, TMPDIR: home, TEMP: home, TMP: home,
        PLAYWRIGHT_HTML_OPEN: 'never', PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(home, 'rapport'), PLAYWRIGHT_BLOB_OUTPUT_DIR: path.join(home, 'rapport'), ...env },
    });
    return { code: r.status, dit: `${r.stdout}${r.stderr}` };
  };
  const reste = () => fs.readdirSync(run, { recursive: true, encoding: 'utf8' }).map((f) => path.join(run, f)).filter((f) => fs.statSync(f).isFile());
  const porteLaValeur = () => reste().filter((f) => fs.readFileSync(f, 'latin1').includes(valeur));

  it('a clean run is green, and keeps its file', () => {
    const { code, dit } = lancer('sain');
    expect(code, dit).toBe(0);
    expect(reste().map((f) => path.basename(f))).toContain('garde.txt');
    expect(refusDe(run)).toBe('');
  }, 60_000);
  it.each([['fichier', 'garde.txt'], ['erreur', 'error-context.md'], ['image', 'photo.png']])('%s: red, and %s is gone', (cas, nom) => {
    const { code, dit } = lancer(cas);
    expect(code).toBe(1);
    expect(dit).toContain('ESSAI REFUSE');
    expect(dit).toContain(nom);
    expect(reste().map((f) => path.basename(f))).not.toContain(nom);
    expect(porteLaValeur()).toEqual([]);
    expect(refusDe(run)).toContain(nom);
  }, 60_000);
  it('its error, hidden before Playwright has it, is told without the value', () => {
    const { code, dit } = lancer('erreur-masquee');
    expect(code).toBe(1);
    expect(dit).toContain('401 pour <secret>');
    expect(dit).not.toContain(valeur);
    expect(reste().map((f) => path.basename(f))).toContain('error-context.md');
    expect(refusDe(run)).toBe('');
  }, 60_000);
  it('killed: what it wrote is read all the same, and its sandbox is gone', () => {
    const { code, dit } = lancer('tue');
    expect(code).toBe(1);
    expect(dit).toContain('garde.txt');
    expect(porteLaValeur()).toEqual([]);
    expect(fs.readdirSync(home).filter((d) => d.startsWith('dorothy-e2e-matrix-live-'))).toEqual([]);
    expect(fs.readFileSync(path.join(home, 'compte-lie.txt'), 'utf8')).toBe('la connexion de quelqu un');
  }, 60_000);
  it.each(['html', 'blob'])('the %s report is refused before anything is played', (nom) => {
    const { code, dit } = lancer('sain', {}, `--reporter=${nom}`);
    expect(code).toBe(1);
    expect(dit).toContain(nom);
    expect(reste().map((f) => path.basename(f))).not.toContain('garde.txt');
  }, 60_000);
});

describe('R22: around another bench', () => {
  const RELIRE = path.resolve('e2e', 'qa-matrice', 'relire.mjs');
  let bac = '';
  beforeEach(() => { bac = path.join(home, 'bac'); fs.mkdirSync(bac); });
  const autour = (sortie: string, ...commande: string[]) => {
    const r = spawnSync(process.execPath, [RELIRE, sortie, bac, ...(commande.length ? ['--', process.execPath, '-e', ...commande] : [])], { encoding: 'utf8', cwd: path.resolve('.') });
    return { code: r.status, dit: `${r.stdout}${r.stderr}` };
  };
  it('a clean one keeps its files and its own code', () => {
    expect(autour(run, `require('fs').writeFileSync(${JSON.stringify(path.join(run, 'ecran.txt'))}, 'rien'); process.exit(3)`).code).toBe(3);
    expect(fs.readdirSync(run).sort()).toEqual([RELU_EN_ENTIER, 'ecran.txt']);
  });
  it('a token renewed twice while it runs is looked for each time, and the value is not said', () => {
    const [un, deux, trois] = ['un', 'deux', 'trois'].map((n) => faux(`R22 ${n}`));
    const connexion = path.join(bac, '.codex', 'auth.json');
    ecrire(connexion, JSON.stringify({ tokens: { access_token: un } }));
    const { code, dit } = autour(run, `const fs = require('fs'); const poser = (v) => fs.writeFileSync(${JSON.stringify(connexion)}, JSON.stringify({ tokens: { access_token: v } }));
      fs.writeFileSync(${JSON.stringify(path.join(run, 'ecran.txt'))}, ${JSON.stringify(deux)}); poser(${JSON.stringify(deux)}); setTimeout(() => poser(${JSON.stringify(trois)}), 2500);`);
    expect(code, dit).toBe(4);
    expect(dit).toContain('ecran.txt');
    for (const v of [un, deux, trois]) expect(dit).not.toContain(v);
    expect(fs.existsSync(path.join(run, 'ecran.txt'))).toBe(false);
    // Its next phase does not wash the refusal away.
    expect(autour(run, '0').code).toBe(4);
  }, 30_000);
  it('a folder that is no run\'s: nothing in it is read, changed or removed', () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const depot = path.join(home, 'depot');
    for (const d of [depot, bac, home]) ecrire(path.join(d, 'photo.png'), png);
    ecrire(path.join(depot, 'package.json'), '{}');
    for (const d of [depot, bac, home, path.join(home, 'nulle-part')]) {
      const { code, dit } = autour(d);
      expect(code, dit).toBe(2);
      expect(dit).toContain('rien n\'a ete lu ni efface');
    }
    for (const d of [depot, bac, home]) expect(fs.readFileSync(path.join(d, 'photo.png'))).toEqual(png);
    expect(fs.existsSync(path.join(home, A_RELIRE))).toBe(false);
  });
});

describe('R18: the project\'s own configuration', () => {
  const lue = async (env: Record<string, string>) => {
    for (const [k, v] of Object.entries({ E2E_REEL: '', E2E_MATRIX: '1', E2E_RUN_DIR: run, TARS_CLI_MATRIX_LIVE: '', ...env })) vi.stubEnv(k, v);
    vi.resetModules();
    return (await import('../playwright.config')).default;
  };
  it('a live run reads itself again, keeps no report, and plays nothing else', async () => {
    const c = await lue({ TARS_CLI_MATRIX_LIVE: '1' });
    expect(c.globalSetup).toEqual(['./e2e/qa-matrice/rien-de-garde-run.ts', './e2e/global-setup.mjs']);
    expect(c.reporter).toEqual([['list']]);
    const motif = c.projects!.find((p) => p.name === 'matrix')!.testMatch as RegExp;
    expect(motif.test('cli-matrix.live.spec.ts')).toBe(true);
    expect(motif.test('cli-matrix.spec.ts')).toBe(false);
  });
  it('any other run is as it was', async () => {
    const c = await lue({});
    expect(c.globalSetup).toBe('./e2e/global-setup.mjs');
    expect(c.reporter).toEqual([['list'], ['html', { open: 'never', outputFolder: 'e2e/report' }]]);
    expect((c.projects!.find((p) => p.name === 'matrix')!.testMatch as RegExp).test('cli-matrix.spec.ts')).toBe(true);
  });
});

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('R20: a sign-in that is there and cannot be read refuses the run', () => {
  const f = path.join(home, '.pi', 'agent', 'auth.json');
  ecrire(f, '{}');
  fs.chmodSync(f, 0);
  apprendreSecrets(home);
  const { refus } = relire(run);
  expect(refus).toEqual([expect.objectContaining({ nom: 'connexion de pi' })]);
  // The refusal is this run's: it is not carried to the next.
  expect(relire(run).refus).toEqual([]);
});

it('R21: read while it is written, a sign-in teaches its whole values and nothing else', () => {
  const [fini, coupe] = [faux('R21 fini'), faux('R21 coupe')];
  ecrire(path.join(home, '.codex', 'auth.json'), `{\n  "auth_mode": "chatgpt",\n  "tokens": {\n    "access_token": "${fini}",\n    "refresh_token_expires_in": 1,\n    "refresh_token": "${coupe}`);
  apprendreSecrets(home);
  const texte = '"auth_mode": "chatgpt", "refresh_token_expires_in": 1, "refresh_token": "';
  expect(redactSecrets(texte)).toBe(texte);
  expect(redactSecrets(fini)).toBe('<secret>');
});
