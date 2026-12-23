/**
 * e2e/qa-matrice/bilan.mjs: the one verdict of the whole real matrix, over the runs that played it (the PC for most, a Mac
 * for the CLIs whose sign-in stays there). Written before the code: every way it can say « proved » when it is not.
 *
 *  B1. A line no run played is left out of the count, or passes, or does not say why.
 *  B2. A red is hidden by a green of another run: played again until it passed.
 *  B3. A run of another version than the one judged is added up, or one that does not say its version; or the version judged
 *      is no commit, its files being changed.
 *  B4. A state the verdict does not know counts for green.
 *  B5. Nothing can ever pass, or what passes does not say which run proved it, or under which name (claude without an account).
 *  B6. Of the instruction files each CLI reads: one read less, or twice, or one too many, is not seen; nor a case that was
 *      not played, that is missing, or that nobody expected; nor ~/.tars left with a file it should not have.
 *  B7. A pair of CLIs nobody played is forgotten: line 1 is green for the pairs it played, and only names the others.
 *  B8. The fingerprint that says which code a run played misses a change of the app or of the bench, or changes with what a
 *      build or an install writes.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { bilanDe, direBilan, jugerRegles } from '../e2e/qa-matrice/bilan.mjs';
import { empreinteDe } from '../e2e/qa-matrice/empreinte.mjs';

const CODE = 'a'.repeat(40);
const version = { code: CODE, commit: 'c'.repeat(40), modifiee: false };
const matrice = { lignes: [{ ligne: 1, titre: 'Un' }, { ligne: 2, titre: 'Deux' }], clis: [{ cli: 'codex', nom: 'Codex' }, { cli: 'grok', nom: 'Grok' }] };
const attendus = [{ cli: 'codex', install: 'neuve', project: 'AGENTS', read: { PA: 1, USER: 1 }, tarsFiles: { 'AGENTS.md': 'absent', 'CLAUDE.md': 'file' } }];
const lus = [{ ...attendus[0], rc: 0, bytes: 12 }];
const rapport = (cli: string, ...etats: string[]) => ({
  cli, nom: cli.toUpperCase(), lignes: etats.map((etat, i) => ({ ligne: i + 1, etat, raison: etat === 'vert' ? '' : `raison ${etat}` })),
  couples: couples(cli),
});
/** Line 1's pairs, beside the lines of a report as the bench writes them: those with `sans` were set aside on that machine. */
const couples = (cli: string, sans: string[] = []) => ['codex', 'grok'].flatMap((y) => (y === cli ? [[cli, cli]] : [[cli, y], [y, cli]]))
  .map(([chef, ouvrier]) => ({ chef, ouvrier, etat: sans.includes(chef) || sans.includes(ouvrier) ? 'pas joue' : 'vert', raison: 'mis de cote' }));
const run = (nom: string, rapports: unknown[], plus: Record<string, unknown> = {}) => ({ nom, code: CODE, rapports, ...plus });
const bilan = (...runs: unknown[]) => bilanDe({ matrice, attendus, version, runs } as Parameters<typeof bilanDe>[0]);
const pc = run('pc', [rapport('codex', 'vert', 'vert'), rapport('grok', 'pas joue', 'pas joue')], { regles: lus });
const mac = run('mac', [rapport('grok', 'vert', 'vert')]);

describe('the verdict of the whole matrix', () => {
  it('B5: is « proved » when every line of every CLI is green between the runs, and names what proved each', () => {
    const b = bilan(pc, mac);
    expect(b).toMatchObject({ prouve: true, refus: '' });
    expect(b.lignes.find((l) => l.cli === 'grok' && l.ligne === 1)).toMatchObject({ etat: 'vert', run: 'mac' });
    expect(direBilan(b)).toMatch(/^MATRICE PROUVÉE/);
    expect(direBilan(b)).toContain('CODEX');
    expect(direBilan(b)).toContain(version.commit);
  });
  it('B1: is not, for a line played by no run, one of its own reason, or a CLI nobody spoke of', () => {
    const b = bilan(pc);
    expect(b.prouve).toBe(false);
    expect(b.lignes.find((l) => l.cli === 'grok' && l.ligne === 1)).toMatchObject({ etat: 'pas joue', raison: 'raison pas joue' });
    expect(direBilan(b)).toMatch(/^PAS PROUVÉ : 2 ligne\(s\) sur 4/);
    expect(direBilan(b)).toContain('raison pas joue');
    const sans = bilan(run('pc', [rapport('codex', 'vert')], { regles: lus }));
    expect(sans.lignes.filter((l) => l.etat !== 'vert').map((l) => [l.cli, l.ligne, l.raison])).toEqual([
      ['codex', 2, 'aucun run ne la joue'], ['grok', 1, 'aucun run ne la joue'], ['grok', 2, 'aucun run ne la joue'],
    ]);
    expect(bilan().prouve).toBe(false);
  });
  it.each(['rouge', 'illisible'])('B2: a %s stays, whatever another run says', (etat) => {
    for (const runs of [[pc, mac, run('bis', [rapport('codex', etat, 'vert')])], [run('bis', [rapport('codex', etat, 'vert')]), pc, mac]]) {
      const b = bilan(...runs);
      expect(b.prouve).toBe(false);
      expect(b.lignes.find((l) => l.cli === 'codex' && l.ligne === 1)).toMatchObject({ etat, run: 'bis' });
    }
  });
  it.each([
    ['of another version', { code: 'b'.repeat(40) }, /autre version : mac/], ['that does not say its version', { code: '' }, /autre version : mac/],
  ])('B3: is refused with a run %s', (_quoi, plus, raison) => {
    const b = bilan(pc, { ...mac, ...plus });
    expect(b.prouve).toBe(false);
    expect(b.refus).toMatch(raison);
    expect(direBilan(b).split('\n')[0]).toMatch(raison);
  });
  it('B7: is not, while a pair was only ever set aside, and names it', () => {
    const codex = rapport('codex', 'vert', 'vert');
    codex.couples = couples('codex', ['grok']);
    const grok = rapport('grok', 'vert', 'vert');
    grok.couples = couples('grok', ['codex']);
    const b = bilan(run('pc', [codex], { regles: lus }), run('mac', [grok]));
    expect(b.prouve).toBe(false);
    expect(b.lignes.find((l) => l.cli === 'codex' && l.ligne === 1)).toMatchObject({ etat: 'pas joue', raison: 'couple jamais joue : codex -> grok, grok -> codex' });
    // Played from the other side, on the other machine, it counts.
    grok.couples = couples('grok');
    expect(bilan(run('pc', [codex], { regles: lus }), run('mac', [grok])).prouve).toBe(true);
  });
  it.each([['changed files', { ...version, modifiee: true }], ['no commit', { ...version, commit: '' }]])('B3: is refused for a version judged on %s', (_quoi, v) => {
    const b = bilanDe({ matrice, attendus, version: v, runs: [pc, mac] } as Parameters<typeof bilanDe>[0]);
    expect(b).toMatchObject({ prouve: false, refus: expect.stringMatching(/commit/) });
  });
  it('B4: a state it does not know is no green', () => {
    const b = bilan(pc, run('mac', [rapport('grok', 'vrt', 'vert')]));
    expect(b.prouve).toBe(false);
    expect(b.lignes.find((l) => l.cli === 'grok' && l.ligne === 1)?.etat).toBe('illisible');
  });
  it('B6: is not, without the instruction files, or with one read wrong', () => {
    expect(bilan({ ...pc, regles: undefined }, mac)).toMatchObject({ prouve: false, regles: [{ etat: 'pas joue' }] });
    expect(bilan({ ...pc, regles: [{ ...lus[0], read: { PA: 2, USER: 1 } }] }, mac)).toMatchObject({ prouve: false, regles: [{ etat: 'rouge' }] });
    expect(bilan(pc, { ...mac, regles: [{ ...lus[0], read: { USER: 1 } }] }).prouve).toBe(false);
    // A machine that could not play them does not undo the one that did.
    expect(bilan(pc, { ...mac, regles: [{ ...attendus[0], pourquoi: 'sur Linux seulement' }] }).prouve).toBe(true);
  });
});

describe('B8: the fingerprint of the code a run played', () => {
  it('changes with the app and the bench, and with nothing a build, an install or a document writes', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'empreinte-'));
    const put = (f: string, s: string) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
    try {
      put('electron/main.ts', 'a');
      put('package.json', '{}');
      const avant = empreinteDe(repo);
      expect(avant).toMatch(/^[0-9a-f]{40}$/);
      for (const f of ['electron/dist/main.js', 'mcp-vault/node_modules/x/i.js', 'mcp-vault/dist/bundle.js', 'test-results/run.json', 'README.md', 'e2e/report/index.html']) put(f, 'x');
      expect(empreinteDe(repo)).toBe(avant);
      const vues = new Set([avant]);
      for (const f of ['electron/main.ts', 'package.json', 'hooks/on-stop.sh', 'mods/tars-state/m.mjs', 'mcp-vault/src/index.ts', 'src/app/page.tsx', 'e2e/qa-matrice/sessions.ts']) { put(f, 'b'); vues.add(empreinteDe(repo)); }
      expect(vues.size).toBe(8);
      fs.renameSync(path.join(repo, 'electron', 'main.ts'), path.join(repo, 'electron', 'autre.ts'));
      expect(vues.has(empreinteDe(repo))).toBe(false);
    } finally { fs.rmSync(repo, { recursive: true, force: true }); }
  });
});

describe('B6: the instruction files each CLI reads', () => {
  const juge = (ligne: Record<string, unknown>) => jugerRegles([{ ...lus[0], ...ligne }], attendus)[0];
  it('are as expected, however long the request was', () => {
    expect(juge({ bytes: 99_999 })).toMatchObject({ etat: 'vert', raison: '' });
  });
  it.each([
    ['one is missing', { read: { USER: 1 } }, 'rouge', /PA lu 0 fois au lieu de 1/], ['one is read twice', { read: { PA: 2, USER: 1 } }, 'rouge', /PA lu 2 fois/],
    ['one more is read', { read: { PA: 1, USER: 1, PC: 1 } }, 'rouge', /PC lu 1 fois au lieu de 0/],
    ['~/.tars holds a file too many', { tarsFiles: { 'AGENTS.md': 'file', 'CLAUDE.md': 'file' } }, 'rouge', /AGENTS\.md : file/],
    ['the CLI failed', { rc: 1, err: 'boum' }, 'illisible', /boum/], ['it was not played', { rc: undefined, pourquoi: 'binaire absent' }, 'pas joue', /binaire absent/],
  ])('say so when %s', (_quoi, ligne, etat, raison) => {
    expect(juge(ligne)).toMatchObject({ etat, raison: expect.stringMatching(raison) });
  });
  it('a case that is missing, and one nobody expected, are both said', () => {
    expect(jugerRegles([], attendus)).toMatchObject([{ etat: 'pas joue' }]);
    expect(jugerRegles([...lus, { ...lus[0], project: 'AUTRE' }], attendus)).toMatchObject([{ etat: 'vert' }, { etat: 'illisible', raison: expect.stringContaining('attendait') }]);
  });
  it('the cases the repository expects are 44, each told from the others', () => {
    const vrais = JSON.parse(fs.readFileSync(path.resolve('e2e', 'qa-matrice', 'regles-lues', 'attendu.json'), 'utf8'));
    expect(vrais).toHaveLength(44);
    expect(jugerRegles(vrais.map((x: object) => ({ ...x, rc: 0 })), vrais).map((x) => x.etat)).toEqual(vrais.map(() => 'vert'));
    expect(new Set(jugerRegles([], vrais).map((x) => x.cas)).size).toBe(44);
  });
});
