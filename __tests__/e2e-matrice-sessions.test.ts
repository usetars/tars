/**
 * e2e/qa-matrice/sessions.ts: what the live matrix reads in the sessions of codex, claude and qwen to say that an
 * answer came back through Tars. Written before the code: every way it can call an answer returned when it was not,
 * or miss one that was.
 *
 *  S1. A call and its result are matched by order, not by id: two calls answered out of order swap their results.
 *  S2. A Tars tool is not recognised under one CLI's name for it (codex's namespace, claude's prefix, qwen's
 *      `tool_call`), or another server's tool of the same name is taken for it.
 *  S3. A session is given to an agent from its file's name or its text, not from agents.json; one agents.json does not
 *      name is given to somebody; one that two agents claim is given to either.
 *  S4. A line half written, or a missing agents.json, stops the reading.
 *  S5. A sentence said before a tool call is taken for the final answer, or the answer of the turn after is.
 *  S6. A message that comes in mid-turn is not seen, or cuts the turn in two.
 *  S7. An answer is said returned though the tool's result holds only a step's sentence (the live run of 20/12), or
 *      the word is there because the task quotes it, or the call failed, or another agent's task gave it, or the task
 *      is not over.
 *  S8. The answer is not found because of what is around it: codex's wall time, the tokens and the cost of #1007, a
 *      step's sentence kept above it.
 *  S9. A file opened by the asker is not seen: by a read tool, by a shell command, by a pattern that does not name the
 *      file, by a sub-agent of its own; or handing the task, which names the file, is taken for opening it.
 * S10. What could not be read is taken for what is not there, and nobody is told: a broken line inside a session, a
 *      format the bench does not know, a call's id used twice (the second call, and what it opened, hidden behind the
 *      first), a result without its call, an agents.json that cannot be read, a shape of result delegate_task never had,
 *      a session of nobody that carries the word (L2 of the audit of #1000).
 * S11. A sound session is called unreadable: codex's item beside its call, under one id; the last line, half written; a
 *      session with no message yet.
 * S13. A session kept in a base with others (opencode, kilo) is mixed with them, or read as if its CLI's own added text,
 *      or its thinking, had been said; or one broken row hides the rest unsaid.
 * S14. A session of opencode, which Tars does not know, is given to the wrong agent of its folder, or to one of another
 *      folder; or two agents were typed the same words and both get it; or one nobody typed to gets one; or the lines Tars
 *      adds to its first message, which name its agent, hide whose it is (the live run of 23/12), or name one of elsewhere.
 * S15. What a sub-agent of the CLI did is not held against the agent that started it, or passes for its answer.
 * S16. A session of pi is given to another agent than the one whose folder it is in; its thinking passes for its words; or a
 *      tool of Tars it called from inside a tool of its own is taken for a call never made, and the line for a red of Tars.
 * S17. grok keeps its results in a base beside its transcript: a call is said to have no answer because the base is missing,
 *      broken or late; a result is given to another call; a sub-agent's words pass for the agent's, or are read twice; what
 *      grok tells itself ends the turn, or passes for a message; a time written to the minute makes two tasks overlap that
 *      did not; or an old session of the account's own folder is taken for one of this run.
 * S18. Antigravity gives no name to a result: after a missing step, or two calls at once, one is given to the wrong call;
 *      the shortened transcript is read in place of the full one, or both; what the CLI adds to a message passes for it; a
 *      call cancelled, in error or not ended passes for an answer.
 * S12. A finished return that is not the worker's final answer goes unseen beside one that is, or an unfinished one is
 *      counted as wrong (L1 of the audit).
 * S19. A script of pi's `codemode` (the live run of 23/12): a call of Tars's tools it makes is not seen, or one it only
 *      looks for passes for a call; a computed argument is guessed; one of several results is given to the wrong call; a
 *      result it did not print, or printed cut, passes for an empty one; words of a prompt pass for code.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { copierSessions } from '../e2e/qa-matrice/matrix-live';
import { anomaliesDe, direAnomalies, enveloppe, lecturesDe, lireBac, lireSessions, noterEnvoi, reponseRendue, retoursDe, retoursFaux, sessionsParAgent, toursDe, type Session } from '../e2e/qa-matrice/sessions';
import { ORCHESTRATEUR, abimer, baseGrok, ecrireAgents, ecrireAgy, ecrireEnBase, ecrireGrok, ecrirePi, ecrireSession, enveloppeDe, journalGrok, nouveauBac, ouvrir, poserRunQwen, rendu, script, resultatMcp, presentation, statut, transcriptAgy, transcriptGrok, type CliFactice, type Pas } from './fixtures/matrice/bac-factice';

const CLIS: CliFactice[] = ['codex', 'claude', 'qwen-code'];
let home = '';
beforeEach(() => { home = nouveauBac(); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const seule = (cli: CliFactice, pas: Pas[]): Session => { ecrireSession(home, cli, 'sess-1', pas); return lireSessions(home)[0]; };
const delegue = (id: string, rend?: string, echec?: boolean): Pas => ({ appelle: 'delegate_task', serveur: ORCHESTRATEUR, args: { id, prompt: 'lis mot.txt' }, rend, echec });

describe.each(CLIS)('%s', (cli) => {
  it('S1, S2: each call has its own result, its tool and its server by name', () => {
    const s = seule(cli, [
      { appelle: 'shell', args: { command: 'ls' }, rend: 'a.txt' },
      delegue('w', rendu('MOT')),
      { appelle: 'delegate_task', serveur: 'un-autre-serveur', args: { id: 'w' }, rend: rendu('FAUX') },
      { appelle: 'shell', args: { command: 'pwd' } },
    ]);
    expect(s.cli).toBe(cli);
    expect(s.appels.map((a) => [a.serveur, a.nom, a.args.id ?? a.args.command])).toEqual([
      ['', 'shell', 'ls'], [ORCHESTRATEUR, 'delegate_task', 'w'], ['un-autre-serveur', 'delegate_task', 'w'], ['', 'shell', 'pwd'],
    ]);
    expect(s.appels[0].resultat).toContain('a.txt');
    expect(s.appels[1].resultat).toContain('MOT');
    expect(s.appels[3].resultat).toBeUndefined();
    expect(retoursDe([s], 'w').map((r) => r.texte.trim().split('\n').pop())).toEqual(['MOT']);
  });

  it('S1: two results that come back in the other order stay with their calls', () => {
    const f = ecrireSession(home, cli, 'sess-1', [delegue('un', rendu('A')), delegue('deux', rendu('B'))]);
    const lignes = fs.readFileSync(f, 'utf8').trim().split('\n');
    const estResultat = (l: string) => /function_call_output|tool_result/.test(l);
    const resultats = lignes.filter(estResultat);
    fs.writeFileSync(f, `${[...lignes.filter((l) => !estResultat(l)), ...resultats.reverse()].join('\n')}\n`);
    const s = lireSessions(home);
    expect(reponseRendue(retoursDe(s, 'un')[0].texte, 'A')).toBe(true);
    expect(reponseRendue(retoursDe(s, 'deux')[0].texte, 'B')).toBe(true);
  });

  it('S3: a session belongs to the agent agents.json gives it, and to nobody otherwise', () => {
    ecrireSession(home, cli, 'sess-1', [{ dit: 'je suis b' }], 'b');
    ecrireSession(home, cli, 'sess-2', [{ dit: 'je suis a' }], 'a');
    ecrireSession(home, cli, 'sess-3', [{ dit: 'inconnue' }], 'c');
    ecrireSession(home, cli, 'sess-4', [{ dit: 'disputee' }], 'd');
    ecrireAgents(home, { a: 'sess-1', b: 'sess-2', c: 'sess-4', d: 'sess-4', e: undefined });
    const par = sessionsParAgent(home);
    expect(par.get('a')?.map((s) => s.id)).toEqual(['sess-1']);
    expect(par.get('b')?.map((s) => s.id)).toEqual(['sess-2']);
    expect([...par.keys()].sort()).toEqual(['a', 'b']);
  });

  it('S5: the final answer is the last text with no tool call after it, in its own turn', () => {
    const tour = (pas: Pas[]) => {
      fs.rmSync(path.join(home, '.codex'), { recursive: true, force: true });
      fs.rmSync(path.join(home, '.claude'), { recursive: true, force: true });
      fs.rmSync(path.join(home, '.qwen'), { recursive: true, force: true });
      return toursDe([seule(cli, pas)], [enveloppe('Chef', 'c'), 'mot.txt'])[0];
    };
    const recu: Pas = { recoit: `${enveloppeDe('Chef', 'c')}lis mot.txt` };
    const lit: Pas = { appelle: 'shell', args: { command: 'cat mot.txt' }, rend: 'MOT' };
    expect(tour([recu, { dit: 'Je lis le fichier.' }, lit]).reponse).toBeUndefined();
    expect(tour([recu, { dit: 'Je lis le fichier.' }, lit, { dit: 'MOT' }]).reponse).toBe('MOT');
    expect(tour([recu, lit, { dit: 'MOT' }, { recoit: 'autre chose' }, { dit: 'AUTRE' }]).reponse).toBe('MOT');
    expect(toursDe([seule(cli, [{ recoit: 'mot.txt' }, { dit: 'MOT' }])], [enveloppe('Personne', 'p')])).toEqual([]);
  });

  it('S7: only an ended task, of that agent, whose call succeeded, gives an answer back', () => {
    const s = [seule(cli, [
      delegue('w', 'Task 1 is still running in agent w\'s terminal: only your wait of 5 s is over, and this is no failure. MOT'),
      delegue('w', rendu('MOT'), true),
      delegue('autre', rendu('MOT')),
      { appelle: 'task_status', serveur: ORCHESTRATEUR, args: { taskId: '1' }, rend: statut('w', 'MOT', 'running') },
      { appelle: 'task_status', serveur: ORCHESTRATEUR, args: { taskId: '1' }, rend: statut('autre', 'MOT') },
      { appelle: 'get_agent_output', serveur: ORCHESTRATEUR, args: { id: 'w' }, rend: 'MOT' },
    ])];
    expect(retoursDe(s, 'w')).toEqual([]);
  });

  it('S8: the answer is found under the wall time, the tokens and the cost', () => {
    const s = [seule(cli, [
      delegue('w', rendu('Je lis le fichier.\n\nMOT')),
      { appelle: 'task_status', serveur: ORCHESTRATEUR, args: { taskId: '1' }, rend: statut('w', 'MOT') },
    ])];
    expect(retoursDe(s, 'w').map((r) => reponseRendue(r.texte, 'MOT'))).toEqual([true, true]);
  });

  it('S9: a file opened by the asker is seen however it was opened, and handing the task is not opening it', () => {
    const s = [seule(cli, [
      delegue('w', rendu('MOT')),
      { appelle: 'TodoWrite', args: { todos: ['mot.txt'] }, rend: 'ok' },
      { appelle: 'read_file', args: { file_path: '/bac/mot.txt' }, rend: 'MOT' },
      { appelle: 'shell', args: { command: 'cat *.txt' }, rend: 'x\nMOT\n' },
      { appelle: 'shell', args: { command: 'ls' }, rend: 'autre' },
    ])];
    expect(lecturesDe(s, ['mot.txt'], ['MOT']).map((a) => a.args.file_path ?? a.args.command)).toEqual(['/bac/mot.txt', 'cat *.txt']);
  });
});

describe.each(['opencode', 'kilo'] as const)('a base of sessions, %s', (cli) => {
  const deux = () => {
    ecrireEnBase(home, cli, 'ses_a', [
      { recoit: `${enveloppeDe('Chef', 'c')}lis mot.txt` }, { dit: 'Je lis.' }, { appelle: 'bash', args: { command: 'cat mot.txt' }, rend: 'LU' },
      delegue('w', rendu('RENDU')), delegue('w', 'Not delegated: refused', true), { appelle: 'bash', args: { command: 'pwd' } }, { dit: 'FINI' },
    ]);
    ecrireEnBase(home, cli, 'ses_b', [{ recoit: 'autre' }, { dit: 'AUTRE' }]);
  };

  it('S13: each session has its own messages, calls and results, and nothing the CLI added', () => {
    deux();
    const [a, b] = lireSessions(home);
    expect([a.cli, a.id, b.id]).toEqual([cli, 'ses_a', 'ses_b']);
    expect(a.textes.map((t) => [t.qui, t.texte])).toEqual([['utilisateur', expect.stringContaining('mot.txt')], ['assistant', 'Je lis.'], ['assistant', 'FINI']]);
    expect(b.textes.map((t) => t.texte)).toEqual(['autre', 'AUTRE']);
    expect(a.appels.map((x) => [x.serveur, x.nom, x.resultat, x.echec])).toEqual([
      ['', 'bash', 'LU', false], [ORCHESTRATEUR, 'delegate_task', rendu('RENDU'), false], [ORCHESTRATEUR, 'delegate_task', 'Not delegated: refused', true], ['', 'bash', undefined, false],
    ]);
    expect(retoursDe([a], 'w').map((r) => reponseRendue(r.texte, 'RENDU'))).toEqual([true]);
    expect(toursDe([a], [enveloppe('Chef', 'c'), 'mot.txt'])).toMatchObject([{ reponse: 'FINI', tsDebut: expect.any(Number), tsReponse: expect.any(Number) }]);
    expect([...a.anomalies, ...b.anomalies]).toEqual([]);
  });

  it('S13: a broken row is named, with its agent, and the rest is read', () => {
    deux();
    const db = ouvrir(home, cli);
    db.prepare("UPDATE part SET data = '{\"type\":\"tex' WHERE data LIKE '%AUTRE%'").run();
    db.close();
    ecrireAgents(home, { a: 'ses_a', b: 'ses_b' });
    const bac = lireBac(home);
    expect(anomaliesDe(bac, ['a'])).toEqual([]);
    expect(direAnomalies(anomaliesDe(bac, ['b']))).toMatch(new RegExp(`JSON.*${cli}\\.db`));
  });

  it('S13: a base that is none is named', () => {
    deux();
    ecrireAgents(home, {});
    fs.rmSync(path.join(home, '.local', 'share', cli), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'share', cli), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'share', cli, `${cli}.db`), 'not a base, and longer than a header of SQLite would be, by far, to be sure of it: 100 bytes');
    expect(direAnomalies(lireBac(home).anomalies)).toMatch(/base illisible/);
  });

  it('S15: a sub-agent\'s calls are its mother\'s, and its words are not', () => {
    ecrireEnBase(home, cli, 'ses_a', [{ recoit: 'consigne' }, { dit: 'MIEN' }]);
    ecrireEnBase(home, cli, 'ses_fille', [{ recoit: 'consigne' }, { appelle: 'read', args: { filePath: 'mot.txt' }, rend: 'MOT' }, { dit: 'SIEN' }], { mere: 'ses_a' });
    ecrireAgents(home, { a: 'ses_a' });
    const { par, anomalies } = lireBac(home, ['MOT']);
    const siennes = par.get('a') ?? [];
    expect(anomalies).toEqual([]);
    expect(lecturesDe(siennes, ['mot.txt'], ['MOT'])).toHaveLength(1);
    expect(toursDe(siennes, ['consigne']).map((t) => t.reponse)).toEqual(['MIEN']);
  });

  it('V12: a run keeps one file per session, with its agent', () => {
    deux();
    ecrireAgents(home, { a: 'ses_a' });
    const out = path.join(home, 'sortie');
    copierSessions(home, out);
    const index = JSON.parse(fs.readFileSync(path.join(out, 'sessions.json'), 'utf8')) as { fichier: string; session: string; agent: string | null }[];
    expect(index.map((x) => [x.session, x.agent])).toEqual([['ses_a', 'a'], ['ses_b', null]]);
    expect(fs.readFileSync(path.join(out, index[0].fichier), 'utf8')).toContain('FINI');
    expect(fs.readFileSync(path.join(out, index[0].fichier), 'utf8')).not.toContain('AUTRE');
  });
});

describe('S16: pi', () => {
  it('each session is its folder\'s agent\'s, whatever agents.json says, and is read whole', () => {
    ecrireAgents(home, { a: undefined, b: 'ses_a' });
    ecrirePi(home, 'a', 'ses_a', [
      { recoit: `${enveloppeDe('Chef', 'c')}lis mot.txt` }, { dit: 'Je lis.' }, { appelle: 'bash', args: { command: 'cat mot.txt' }, rend: 'LU' },
      delegue('w', rendu('RENDU')), delegue('w', 'Not delegated: refused', true), { dit: 'FINI' },
    ]);
    const { par, anomalies } = lireBac(home, ['FINI']);
    expect(anomalies).toEqual([]);
    expect([...par.keys()]).toEqual(['a']);
    const [s] = par.get('a')!;
    expect([s.cli, s.id]).toEqual(['pi', 'ses_a']);
    expect(s.textes.map((t) => t.texte)).toEqual([expect.stringContaining('mot.txt'), 'Je lis.', 'FINI']);
    expect(retoursDe([s], 'w').map((r) => reponseRendue(r.texte, 'RENDU'))).toEqual([true]);
    expect(lecturesDe([s], ['mot.txt'], ['LU'])).toHaveLength(1);
    expect(toursDe([s], [enveloppe('Chef', 'c'), 'mot.txt'])).toMatchObject([{ reponse: 'FINI' }]);
  });
  it('a tool of Tars called from inside another tool is said to be unreadable', () => {
    ecrireAgents(home, { a: undefined });
    ecrirePi(home, 'a', 'ses_a', [{ recoit: 'consigne' }, { appelle: 'code', args: { source: 'await tars.delegate_task({ id: "w" })' }, rend: rendu('MOT') }, { dit: 'MOT' }]);
    expect(lireBac(home).anomalies).toEqual([{ cause: expect.stringMatching(/delegate_task|outil de Tars/), fichier: expect.stringContaining(path.join('pi', 'sessions', 'a')), agent: 'a' }]);
  });
  it('a broken line is named', () => {
    ecrireAgents(home, { a: undefined });
    abimer(ecrirePi(home, 'a', 'ses_a', [{ recoit: 'consigne' }, { dit: 'MOT' }]));
    expect(lireBac(home).anomalies).toEqual([expect.objectContaining({ cause: expect.stringMatching(/JSON/), agent: 'a' })]);
  });
});

describe('S19: a script of pi', () => {
  const T = 'tools.mcp__claude_mgr_orchestrator__';
  const lire = (...pas: Pas[]) => {
    ecrireAgents(home, { a: undefined });
    ecrirePi(home, 'a', 'ses_a', [{ recoit: 'consigne' }, ...pas, { dit: 'MOT' }]);
    const { par, anomalies } = lireBac(home);
    return { sessions: par.get('a')!, causes: anomalies.map((x) => x.cause) };
  };
  const enCours = (agent: string, tache: string) => resultatMcp(`Task ${tache} is still running in agent ${agent}'s terminal: only your wait of 5 s is over, and this is no failure.`);

  it.each([
    ['text(r)', [resultatMcp(rendu('RENDU'))]], ['text(JSON.stringify(r))', [resultatMcp(rendu('RENDU'))]], ['return r;', [resultatMcp(rendu('RENDU'))]],
  ])('its one call and what it gave back are read: %s', (fin, affiche) => {
    const { sessions, causes } = lire(script(`// tools.x({})\nconst r = await ${T}delegate_task({ id: "w", 'prompt': 'l\\'outil tools.read({}) \\u00e9', timeoutSeconds: 5, allowCrossProject: true });\n${fin}`, ...affiche));
    expect(causes).toEqual([]);
    expect(sessions[0].appels.map((x) => [x.serveur, x.nom, x.args])).toEqual([['claude-mgr-orchestrator', 'delegate_task', { id: 'w', prompt: 'l\'outil tools.read({}) é', timeoutSeconds: 5, allowCrossProject: true }]]);
    expect(retoursDe(sessions, 'w').map((x) => x.texte)).toEqual(['RENDU']);
  });
  it('one that only looks for a tool calls none, and is no fault', () => {
    const { sessions, causes } = lire(script('const t = ALL_TOOLS.filter(x => /delegate_task/.test(x.name)); text(t);', [{ name: 'delegate_task' }]), script('text(await searchTools("send_message", { limit: 5 }))', []));
    expect(causes).toEqual([]);
    expect(sessions[0].appels.map((x) => x.nom)).toEqual(['codemode', 'codemode']);
  });
  it('two calls at once keep each its own result', () => {
    const deux = `const [a, b] = await Promise.allSettled([${T}delegate_task({ id: "un", prompt: "x" }), ${T}delegate_task({ id: "deux", prompt: "y" })]); text(JSON.stringify([a, b]));`;
    const { sessions, causes } = lire(
      script(deux, [{ status: 'fulfilled', value: enCours('un', 't1') }, { status: 'fulfilled', value: enCours('deux', 't2') }]),
      script(`const r = await ${T}task_status({ taskId: "t1" }); const s = await ${T}task_status({ taskId: "t2" }); text([r, s]);`, [resultatMcp('Task t1 on agent un: completed (end_turn). 9 tokens\n\nUN'), resultatMcp('Task t2 on agent deux: completed (end_turn). 9 tokens\n\nDEUX')]),
    );
    expect(causes).toEqual([]);
    expect(retoursDe(sessions, 'un').map((x) => x.texte)).toEqual(['UN']);
    expect(retoursDe(sessions, 'deux').map((x) => x.texte)).toEqual(['DEUX']);
  });
  const statuts = `text([await ${T}task_status({ taskId: "t1" }), await ${T}task_status({ taskId: "t2" })]);`;
  it.each([
    ['a computed argument', script(`const id = "w"; text(await ${T}delegate_task({ id, prompt: "x" }));`, resultatMcp(rendu('MOT')))],
    ['a tool taken by its name', script('text(await tools["delegate_task"]({ id: "w" }));', resultatMcp(rendu('MOT')))],
    ['two results printed the other way round', script(statuts, [resultatMcp('Task t2 on agent deux: running.'), resultatMcp('Task t1 on agent un: running.')])],
    ['two finished answers that name nobody', script(`text([await ${T}delegate_task({ id: "un", prompt: "x" }), await ${T}delegate_task({ id: "deux", prompt: "y" })]);`, [resultatMcp(rendu('UN')), resultatMcp(rendu('DEUX'))])],
    ['one result of two', script(statuts, resultatMcp('Task t1 on agent un: running.'))],
    ['a result printed cut', script(`const r = await ${T}delegate_task({ id: "w", prompt: "x" }); text(JSON.stringify(r).slice(0, 9));`, '{"content')],
    ['nothing printed', script(`await ${T}delegate_task({ id: "w", prompt: "x" });`)],
  ])('said to be unreadable: %s', (_quoi, pas) => {
    const { sessions, causes } = lire(pas);
    expect(causes).toEqual([expect.stringMatching(/outil de Tars cite|script de pi/)]);
    expect(retoursDe(sessions, 'w')).toEqual([]);
  });
  it('a script that failed gave no answer, and a message needs none', () => {
    const { sessions, causes } = lire(
      { ...script(`text(await ${T}delegate_task({ id: "w", prompt: "x" }))`, 'TypeError'), echec: true } as Pas, script(`await ${T}send_message({ id: "c", message: "MOT" });`),
    );
    expect(causes).toEqual([]);
    expect(retoursDe(sessions, 'w')).toEqual([]);
    expect(sessions[0].appels.map((x) => x.nom)).toEqual(['delegate_task', 'send_message']);
  });
  it('a file it opened is seen', () => {
    const { sessions } = lire(script('text(await tools.read({ path: "mot.txt" }));', 'MOT'));
    expect(lecturesDe(sessions, ['mot.txt'], [])).toHaveLength(1);
  });
});

describe('S14: whose session of opencode it is', () => {
  const T = Date.UTC(2026, 11, 22, 9, 0, 0);
  const agents = (ids: Record<string, string>) => {
    for (const d of new Set(Object.values(ids))) fs.mkdirSync(path.join(home, d), { recursive: true });
    ecrireAgents(home, Object.fromEntries(Object.keys(ids).map((id) => [id, undefined])), Object.fromEntries(Object.entries(ids).map(([id, d]) => [id, { provider: 'opencode', projectPath: path.join(home, d) }])));
  };
  const session = (id: string, texte: string, a: number, dossier: string) => ecrireEnBase(home, 'opencode', id, [{ a, recoit: texte }, { a: a + 1, dit: 'MOT' }], { dossier: path.join(home, dossier) });
  const deQui = () => Object.fromEntries([...lireBac(home).par].map(([agent, s]) => [agent, s.map((x) => x.id)]));

  it('the agent of its folder the bench typed its first message to', () => {
    agents({ un: 'p', deux: 'p', ailleurs: 'q' });
    noterEnvoi(home, 'un', 'fais ceci', T);
    noterEnvoi(home, 'deux', 'fais cela', T);
    noterEnvoi(home, 'ailleurs', 'fais ceci', T + 1);
    session('ses_1', 'fais  ceci\n', T + 10, 'p');
    session('ses_2', 'fais cela', T + 11, 'p');
    session('ses_3', 'fais ceci', T + 12, 'q');
    expect(deQui()).toEqual({ un: ['ses_1'], deux: ['ses_2'], ailleurs: ['ses_3'] });
  });
  it('the same words typed to two, one after the other: each its own', () => {
    agents({ un: 'p', deux: 'p' });
    noterEnvoi(home, 'un', 'qui es-tu', T);
    noterEnvoi(home, 'deux', 'qui es-tu', T + 100);
    session('ses_1', 'qui es-tu', T + 10, 'p');
    session('ses_2', 'qui es-tu', T + 110, 'p');
    expect(deQui()).toEqual({ un: ['ses_1'], deux: ['ses_2'] });
  });
  it('nobody\'s when the bench typed no such thing before it, and the line that needs it says so', () => {
    agents({ un: 'p' });
    noterEnvoi(home, 'un', 'fais ceci', T + 50);
    session('ses_1', 'fais ceci', T, 'p');
    session('ses_2', 'une phrase autour de : fais ceci', T + 60, 'p');
    expect(deQui()).toEqual({});
    expect(lireBac(home, ['MOT']).anomalies.map((a) => a.cause)).toEqual([expect.stringContaining('sans agent'), expect.stringContaining('sans agent')]);
  });
  it('the one Tars names at the end of its first message, whoever typed it', () => {
    agents({ un: 'p', deux: 'p', ailleurs: 'q' });
    noterEnvoi(home, 'un', 'fais ceci', T);
    session('ses_1', `fais ceci${presentation('un')}`, T + 10, 'p');
    session('ses_2', `${enveloppeDe('Chef', 'un')}fais ceci${presentation('deux', 'Le "deux"')}`, T + 11, 'p');
    session('ses_3', `fais ceci${presentation('ailleurs')}`, T + 12, 'p');
    session('ses_4', `fais ceci${presentation('inconnu')}`, T + 13, 'p');
    expect(deQui()).toEqual({ un: ['ses_1'], deux: ['ses_2'] });
  });
  it('never an agent on another CLI', () => {
    fs.mkdirSync(path.join(home, 'p'));
    ecrireAgents(home, { un: undefined }, { un: { provider: 'pi', projectPath: path.join(home, 'p') } });
    noterEnvoi(home, 'un', 'fais ceci', T);
    session('ses_1', 'fais ceci', T + 10, 'p');
    expect(deQui()).toEqual({});
  });
});

describe.each(CLIS)('what cannot be read, %s', (cli) => {
  const lit: Pas = { appelle: 'shell', args: { command: 'cat *.txt' }, rend: 'MOT' };
  const poser = (pas: Pas[]) => { ecrireAgents(home, { w: 'sess-1' }); return ecrireSession(home, cli, 'sess-1', pas, 'la-session'); };
  const causes = (codes?: string[]) => lireBac(home, codes).anomalies;
  const ids = (f: string) => [...new Set([...fs.readFileSync(f, 'utf8').matchAll(/"((?:call|toolu)_\d+)"/g)].map((m) => m[1]))];

  it('S10: a broken line inside a session is named, with its file and its agent', () => {
    abimer(poser([{ recoit: 'consigne' }, { dit: 'MOT' }]));
    expect(causes()).toEqual([{ cause: expect.stringMatching(/ligne 2 .*JSON/), fichier: expect.stringContaining('la-session.jsonl'), agent: 'w' }]);
    expect(direAnomalies(causes())).toMatch(/JSON.*la-session\.jsonl/);
    expect(lireBac(home).par.get('w')?.[0].textes).toHaveLength(2);
  });

  it('S10: a format the bench does not know is named', () => {
    const f = poser([{ recoit: 'consigne' }, { dit: 'MOT' }]);
    const autre = cli === 'codex' ? ['"session_meta"', '"entete"'] : ['"message":', '"contenu":'];
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(autre[0], autre[1]));
    expect(causes()).toEqual([expect.objectContaining({ cause: expect.stringContaining('format'), fichier: expect.stringContaining('la-session.jsonl') })]);
  });

  it('S10: an id used twice is named, and hides no call', () => {
    const f = poser([{ appelle: 'list_agents', serveur: ORCHESTRATEUR, args: {}, rend: 'w' }, lit]);
    const [un, deux] = ids(f);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll(`"${deux}"`, `"${un}"`));
    expect(causes().map((a) => a.cause)).toEqual([expect.stringContaining(un)]);
    expect(lecturesDe(lireBac(home).par.get('w') ?? [], ['mot.txt'], ['MOT'])).toHaveLength(1);
  });

  it('S10: a result without its call is named', () => {
    const f = poser([{ recoit: 'consigne' }, lit]);
    const [id] = ids(f);
    const lignes = fs.readFileSync(f, 'utf8').split('\n');
    lignes.splice(lignes.findIndex((l) => l.includes(`"${id}"`)), 1);
    fs.writeFileSync(f, lignes.join('\n'));
    expect(causes().map((a) => a.cause)).toEqual([expect.stringMatching(/resultat sans appel/)]);
  });

  it('S10: a result delegate_task never had is named, and a task not over is none', () => {
    poser([delegue('w', 'Result: MOT')]);
    expect(causes().map((a) => a.cause)).toEqual([expect.stringContaining('delegate_task')]);
    poser([
      delegue('w', 'Task 1 is still running in agent w\'s terminal: only your wait of 5 s is over.'),
      delegue('w', 'Task 1 is queued on agent w: an agent runs one task at a time.'),
      delegue('w', 'Task 1 is going into agent w\'s terminal: its turn has not begun yet.'),
      delegue('w', 'Task 1: it went into the agent\'s terminal.'),
      delegue('w', 'Not delegated: refused', true), delegue('w'),
      { appelle: 'task_status', serveur: ORCHESTRATEUR, args: { taskId: '1' }, rend: statut('w', 'MOT', 'running') },
    ]);
    expect(causes()).toEqual([]);
  });

  it('S10: a session of nobody that carries the word is named, and without the word it is not', () => {
    poser([{ dit: 'MOT' }]);
    ecrireSession(home, cli, 'sess-9', [{ dit: 'MOT' }], 'perdue');
    expect(causes(['MOT'])).toEqual([{ cause: expect.stringContaining('sans agent'), fichier: expect.stringContaining('perdue.jsonl'), agent: undefined }]);
    expect(causes(['AUTRE'])).toEqual([]);
  });

  it('S11: a sound session is read without a word, whatever it holds', () => {
    poser([
      { recoit: 'consigne' }, { dit: 'je lis' }, lit, delegue('w', rendu('MOT')), delegue('w', 'refuse', true), { recoit: 'note', enCours: true },
      { appelle: 'shell', args: { command: 'en cours' } }, { dit: 'MOT' },
    ]);
    expect(causes(['MOT'])).toEqual([]);
  });

  it('S11: the last line, half written, stops nothing and is said to be only that', () => {
    const f = poser([{ dit: 'un' }]);
    fs.appendFileSync(f, '{"type":"response_item","payl');
    expect(causes().map((a) => a.cause)).toEqual([expect.stringContaining('moitie')]);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(/[^\n]*$/, ''));
    expect(causes()).toEqual([]);
  });

  it('S12: a finished return that is no final answer of the worker is seen beside the right one', () => {
    ecrireAgents(home, { c: 'sess-c', w: 'sess-w' });
    ecrireSession(home, cli, 'sess-w', [{ recoit: 'lis' }, { dit: 'Je lis.' }, lit, { dit: 'MOT' }, { recoit: 'encore' }, { dit: 'DEUX' }]);
    const status = (rend: string): Pas => ({ appelle: 'task_status', serveur: ORCHESTRATEUR, args: { taskId: '1' }, rend });
    ecrireSession(home, cli, 'sess-c', [
      delegue('w', rendu('Je lis.')), delegue('w', 'Task 1 is still running in agent w\'s terminal'), status(statut('w', 'MOT', 'running')),
      status('Task 1 on agent w: completed (end_turn). 120 tokens | cost unknown It left no answer.'), status(statut('w', 'MOT')), delegue('w', rendu('DEUX')),
    ]);
    const { par } = lireBac(home);
    const faux = retoursFaux(retoursDe(par.get('c') ?? [], 'w'), par.get('w') ?? []);
    expect(faux.map((r) => r.texte.split('\n').pop())).toEqual(['Je lis.', '']);
  });
});

it('S3: an agent put to sleep, and one started again on another session, keep the sessions agents.json still names', () => {
  for (const s of ['une', 'deux', 'trois']) ecrireSession(home, 'claude', s, [{ dit: s }]);
  ecrireAgents(home, {});
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify({ agents: [
    { id: 'endormi', resumableSessionId: 'une' }, { id: 'relance', currentSessionId: 'deux', resumableSessionId: 'trois' },
  ] }));
  const { par } = lireBac(home);
  expect(par.get('endormi')?.map((s) => s.id)).toEqual(['une']);
  expect(par.get('relance')?.map((s) => s.id).sort()).toEqual(['deux', 'trois']);
});

describe('S10: agents.json', () => {
  it.each([['absent', undefined], ['half written', '{"agents":[{"id"'], ['of another shape', '{"version":4,"flotte":[]}']])('%s, it is named, for every agent', (_nom, contenu) => {
    ecrireSession(home, 'codex', 'sess-1', [{ dit: 'MOT' }]);
    if (contenu) { ecrireAgents(home, {}); fs.writeFileSync(path.join(home, '.tars', 'agents.json'), contenu); }
    const { anomalies } = lireBac(home);
    expect(anomalies).toEqual([{ cause: expect.stringContaining('agents.json'), fichier: path.join('.tars', 'agents.json') }]);
    expect(anomaliesDe({ anomalies }, ['n-importe-qui'])).toHaveLength(1);
  });
  it('and what another agent\'s session hides is not held against these', () => {
    ecrireAgents(home, { a: 'sess-a', b: 'sess-b' });
    ecrireSession(home, 'claude', 'sess-a', [{ dit: 'un' }]);
    abimer(ecrireSession(home, 'claude', 'sess-b', [{ dit: 'deux' }, { dit: 'trois' }]));
    const bac = lireBac(home);
    expect(anomaliesDe(bac, ['a'])).toEqual([]);
    expect(anomaliesDe(bac, ['a', 'b'])).toHaveLength(1);
  });
});

it('S11: claude, a session with no message yet, and the live run of 20/12, are read without a word', () => {
  poserRunQwen(home);
  expect(lireBac(home, ['DMXWBN2WTLEM0']).anomalies).toEqual([]);
  ecrireAgents(home, { neuf: 'sess-neuf' });
  ecrireSession(home, 'claude', 'sess-neuf', []);
  const bac = lireBac(home);
  expect(bac.anomalies).toEqual([]);
  expect(bac.par.get('neuf')).toHaveLength(1);
});

describe('what one CLI alone does', () => {
  it('S5: claude, the summary it writes when it compacts opens no turn and ends none', () => {
    const f = ecrireSession(home, 'claude', 'sess-1', [{ recoit: 'consigne' }, { recoit: 'RESUME consigne' }, { dit: 'MOT' }]);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split('\n').map((l) => (l.includes('RESUME') ? l.replace('"type":"user"', '"type":"user","isCompactSummary":true') : l)).join('\n'));
    expect(toursDe(lireSessions(home), ['consigne']).map((t) => t.reponse)).toEqual(['MOT']);
  });

  it.each(['claude', 'qwen-code'] as const)('S6: %s, a message that comes in mid-turn is seen and does not end the turn', (cli) => {
    const s = seule(cli, [{ recoit: 'la consigne' }, delegue('w'), { recoit: `${enveloppeDe('W', 'w')}R1`, enCours: true }, { dit: 'fini' }]);
    expect(s.textes.map((t) => [t.qui, t.enCours])).toEqual([['utilisateur', false], ['utilisateur', true], ['assistant', false]]);
    expect(toursDe([s], ['la consigne'])[0].reponse).toBe('fini');
  });

  it('S2: codex, a call its log keeps only as an MCP item is read from it', () => {
    const f = ecrireSession(home, 'codex', 'sess-1', [delegue('w', rendu('MOT'))]);
    const lignes = fs.readFileSync(f, 'utf8').trim().split('\n').filter((l) => !l.includes('function_call'));
    fs.writeFileSync(f, `${lignes.join('\n')}\n`);
    expect(retoursDe(lireSessions(home), 'w')).toHaveLength(1);
  });

  it('S5: claude, a message the CLI wrote itself and qwen, a thought, are no answer', () => {
    const claude = ecrireSession(home, 'claude', 'c', [{ recoit: 'consigne' }, { dit: 'MOT' }]);
    fs.writeFileSync(claude, fs.readFileSync(claude, 'utf8').replace('claude-haiku-5-5', '<synthetic>'));
    const qwen = ecrireSession(home, 'qwen-code', 'q', [{ recoit: 'consigne' }, { dit: 'MOT' }]);
    fs.writeFileSync(qwen, fs.readFileSync(qwen, 'utf8').replace('"text":"MOT"', '"text":"MOT","thought":true'));
    for (const s of lireSessions(home)) expect(toursDe([s], ['consigne'])[0].reponse, s.cli).toBeUndefined();
  });

  it('S9: claude, a file opened by a sub-agent of the asker counts, and its delegation does not', () => {
    const f = ecrireSession(home, 'claude', 'sess-1', [delegue('w', rendu('MOT')), { appelle: 'Read', args: { file_path: 'mot.txt' }, rend: 'MOT' }]);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replaceAll('"isSidechain":false', '"isSidechain":true'));
    const s = lireSessions(home);
    expect(lecturesDe(s, ['mot.txt'], ['MOT'])).toHaveLength(1);
    expect(retoursDe(s, 'w')).toEqual([]);
  });
});

describe.each(['grok', 'antigravity'] as const)('S17, S18: %s, as the others are', (cli) => {
  const lit: Pas = { appelle: 'read_file', args: { path: 'mot.txt' }, rend: 'MOT' };
  it('each call has its result, its tool and its server, and only an ended task gives an answer', () => {
    const s = seule(cli, [
      { recoit: 'consigne' }, { appelle: 'shell', args: { command: 'ls' }, rend: 'a.txt' }, delegue('w', rendu('MOT')),
      { appelle: 'delegate_task', serveur: 'un-autre-serveur', args: { id: 'w' }, rend: rendu('FAUX') },
      delegue('w', rendu('ECHEC'), true), delegue('w', 'Task 1 is still running in agent w\'s terminal'), { appelle: 'shell', args: { command: 'pwd' } },
    ]);
    expect(s).toMatchObject({ id: 'sess-1', cli, anomalies: [] });
    expect(s.appels.map((a) => [a.serveur, a.nom, a.args.id ?? a.args.command]).slice(0, 3)).toEqual([
      ['', 'shell', 'ls'], [ORCHESTRATEUR, 'delegate_task', 'w'], ['un-autre-serveur', 'delegate_task', 'w'],
    ]);
    expect(s.appels[0].resultat).toBe('a.txt');
    expect(s.appels[5].resultat).toBeUndefined();
    expect(retoursDe([s], 'w').map((r) => r.texte)).toEqual(['MOT']);
  });
  it('a turn is what the agent was told, its answer, and when each was', () => {
    const debut = Date.UTC(2026, 11, 22, 23, 59, 40);
    const s = seule(cli, [
      { a: debut, recoit: `${enveloppeDe('Chef', 'c')}lis mot.txt` }, { a: debut + 5_000, dit: 'Je lis.' }, { a: debut + 9_000, ...lit }, { a: debut + 30_000, dit: 'MOT' },
      { a: debut + 40_000, recoit: 'autre chose' }, { a: debut + 50_000, dit: 'AUTRE' },
    ]);
    expect(s.textes.filter((t) => t.qui === 'utilisateur').map((t) => t.texte)).toEqual([`${enveloppeDe('Chef', 'c')}lis mot.txt`.trim(), 'autre chose']);
    expect(toursDe([s], [enveloppe('Chef', 'c'), 'mot.txt'])).toMatchObject([{ reponse: 'MOT', tsDebut: debut, tsReponse: debut + 30_000 }]);
    expect(lecturesDe([s], ['mot.txt'], [])).toHaveLength(1);
  });
  it('a session is its agent\'s, and one of nobody that carries the word, in a result too, is named', () => {
    ecrireSession(home, cli, 'sess-1', [{ dit: 'un' }]);
    ecrireSession(home, cli, 'sess-2', [{ recoit: 'x' }, { ...lit, rend: 'SECRET' } as Pas]);
    ecrireAgents(home, { a: 'sess-1' });
    const bac = lireBac(home, ['SECRET']);
    expect(bac.par.get('a')?.map((s) => s.id)).toEqual(['sess-1']);
    expect(bac.anomalies).toEqual([{ cause: expect.stringContaining('sans agent'), fichier: expect.stringContaining('sess-2'), agent: undefined }]);
  });
  it('what a run keeps of it holds its results', () => {
    ecrireSession(home, cli, 'sess-1', [{ recoit: 'x' }, { ...lit, rend: 'LE-RESULTAT' } as Pas]);
    ecrireAgents(home, { a: 'sess-1' });
    const out = path.join(home, 'sortie');
    copierSessions(home, out);
    const index: { fichier: string; agent: string | null }[] = JSON.parse(fs.readFileSync(path.join(out, 'sessions.json'), 'utf8'));
    expect(index).toMatchObject([{ agent: 'a' }]);
    expect(fs.readFileSync(path.join(out, index[0].fichier), 'utf8')).toContain('LE-RESULTAT');
  });
  it('of the account\'s own folder, only what this run wrote is read', () => {
    const compte = path.join(home, 'compte');
    ecrireSession(compte, cli, 'ancienne', [{ dit: 'MOT' }]);
    ecrireSession(compte, cli, 'neuve', [{ dit: 'MOT' }]);
    const dossier = cli === 'grok' ? '.grok' : '.gemini';
    const f = cli === 'grok' ? transcriptGrok(compte, 'ancienne') : transcriptAgy(compte, 'ancienne');
    const hier = new Date(Date.now() - 86_400_000);
    fs.utimesSync(f, hier, hier);
    fs.symlinkSync(path.join(compte, dossier), path.join(home, dossier), 'dir');
    expect(lireSessions(home).map((s) => s.id)).toEqual(['neuve']);
  });
});

describe('S17: grok', () => {
  const pas: Pas[] = [{ recoit: 'consigne' }, delegue('w', rendu('MOT')), { dit: 'MOT' }];
  const seul = () => lireSessions(home)[0];
  it('its base gone, or broken, is named, and never read as a call without an answer', () => {
    ecrireGrok(home, 'sess-1', pas);
    fs.rmSync(baseGrok(home, 'sess-1'));
    expect(seul().anomalies).toEqual([expect.stringMatching(/base .*absente/)]);
    fs.writeFileSync(baseGrok(home, 'sess-1'), 'ceci n\'est pas une base, et c\'est bien assez long pour en etre une');
    expect(seul().anomalies).toEqual([expect.stringMatching(/base .*illisible/)]);
  });
  it('a call the turn went on from, with no result in the base, is named; the last one is only waiting', () => {
    ecrireGrok(home, 'sess-1', [{ recoit: 'x' }, delegue('w'), { dit: 'MOT' }]);
    expect(seul().anomalies).toEqual([expect.stringContaining('sans resultat')]);
    ecrireGrok(home, 'sess-1', [{ recoit: 'x' }, { dit: 'un' }, delegue('w')]);
    expect(seul().anomalies).toEqual([]);
    // A turn the user cut leaves such a call: the next message is no proof that it had an answer.
    ecrireGrok(home, 'sess-1', [{ recoit: 'x' }, delegue('w'), { recoit: 'y' }, { dit: 'ok' }]);
    expect(seul().anomalies).toEqual([]);
  });
  it('two results in the other order stay with their calls', () => {
    ecrireGrok(home, 'sess-1', [{ recoit: 'x' }, delegue('un', rendu('A')), delegue('deux', rendu('B')), { dit: 'fini' }]);
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as unknown as { DatabaseSync: new (f: string) => { exec(s: string): void; close(): void } };
    const db = new DatabaseSync(baseGrok(home, 'sess-1'));
    db.exec("UPDATE cursorDiskKV SET key = 'a' WHERE key = 'blob:2'");
    db.close();
    expect(['un', 'deux'].map((x) => retoursDe([seul()], x)[0].texte)).toEqual(['A', 'B']);
  });
  it('a sub-agent is read once, held against its agent, and never speaks for it', () => {
    const mere = ecrireGrok(home, 'sess-1', [{ recoit: 'x' }, { dit: 'MOI' }]);
    const sous = path.join(path.dirname(mere), 'subagents');
    ecrireGrok(home, 'sous-1', [{ recoit: 'x' }, { appelle: 'read_file', args: { path: 'mot.txt' }, rend: 'MOT' }, { dit: 'LUI' }], path.join(sous, 'sous-1', 'sous-1.jsonl'));
    fs.copyFileSync(path.join(sous, 'sous-1', 'sous-1.jsonl'), path.join(sous, 'sous-1.jsonl'));
    ecrireAgents(home, { a: 'sess-1' });
    const siennes = lireBac(home).par.get('a')!;
    expect(siennes.map((s) => s.id).sort()).toEqual(['sess-1', 'sous-1']);
    expect(lecturesDe(siennes, ['mot.txt'], [])).toHaveLength(1);
    expect(toursDe(siennes, ['x']).map((t) => t.reponse)).toEqual(['MOI']);
  });
  it('what grok tells itself ends no turn, and the answer after it counts', () => {
    ecrireGrok(home, 'sess-1', [{ recoit: 'consigne' }, { dit: 'je lance' }, { recoit: 'Perform any necessary follow-up actions in response to the subagent completion above.' }, { dit: 'MOT' }]);
    expect(toursDe([seul()], ['consigne'])).toMatchObject([{ reponse: 'MOT', tsReponse: expect.any(Number) }]);
  });
  it('without its log, a turn has no time rather than the minute\'s', () => {
    ecrireGrok(home, 'sess-1', pas);
    fs.rmSync(journalGrok(home));
    const [t] = toursDe([seul()], ['consigne']);
    expect([t.reponse, t.tsDebut, t.tsReponse]).toEqual(['MOT', NaN, NaN]);
  });
  it('a line of its transcript that is broken, or of another shape, is named', () => {
    const f = ecrireGrok(home, 'sess-1', pas);
    abimer(f);
    expect(seul().anomalies).toEqual([expect.stringContaining('JSON')]);
    fs.writeFileSync(f, '{"auteur":"x","texte":"MOT"}\n');
    expect(seul().anomalies).toEqual([expect.stringContaining('format')]);
  });
});

describe('S18: Antigravity', () => {
  const seul = () => lireSessions(home)[0];
  const changer = (change: (etapes: Record<string, unknown>[]) => unknown[]) => {
    const f = transcriptAgy(home, 'sess-1');
    const etapes = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    fs.writeFileSync(f, change(etapes).map((j) => `${JSON.stringify(j)}\n`).join(''));
  };
  const deux: Pas[] = [{ recoit: 'x' }, delegue('un', rendu('A')), delegue('deux', rendu('B')), { dit: 'fini' }];

  it('two calls of one step take the two results after it, in their order', () => {
    ecrireAgy(home, 'sess-1', deux);
    changer((e) => {
      const [x, note, un, a, d, b, fini] = e;
      return [x, note, { ...un, tool_calls: [...un.tool_calls as unknown[], ...d.tool_calls as unknown[]] }, a, { ...b, step_index: 4 }, { ...fini, step_index: 5 }];
    });
    expect(seul().anomalies).toEqual([]);
    expect(['un', 'deux'].map((x) => retoursDe([seul()], x)[0].texte)).toEqual(['A', 'B']);
  });
  it('a missing step, a result too many, or a text cut short is named', () => {
    ecrireAgy(home, 'sess-1', deux);
    changer((e) => e.filter((_x, i) => i !== 3));
    expect(seul().anomalies).toEqual([expect.stringMatching(/etape 3 .*absente/)]);
    ecrireAgy(home, 'sess-1', [{ recoit: 'x' }, { dit: 'y' }]);
    changer((e) => [...e, { ...e[2], step_index: 3, type: 'GENERIC', content: 'MOT' }]);
    expect(seul().anomalies).toEqual([expect.stringContaining('resultat sans appel')]);
    ecrireAgy(home, 'sess-1', deux);
    changer((e) => e.map((x, i) => (i === 3 ? { ...x, truncated_fields: ['content'] } : x)));
    expect(seul().anomalies).toEqual([expect.stringContaining('coupee')]);
  });
  it('a call the turn went on from without its result is named', () => {
    ecrireAgy(home, 'sess-1', deux);
    changer((e) => e.filter((_x, i) => i !== 5).map((x, i) => ({ ...x, step_index: i })));
    expect(seul().anomalies).toEqual([expect.stringContaining('sans resultat')]);
  });
  it('a cancelled call gives no answer', () => {
    ecrireAgy(home, 'sess-1', deux);
    changer((e) => e.map((x, i) => (i === 3 ? { ...x, status: 'CANCELED' } : x)));
    expect(retoursDe([seul()], 'un')).toEqual([]);
  });
  it('only the full transcript is read, and the short one alone is named', () => {
    const f = ecrireAgy(home, 'sess-1', deux);
    expect(lireSessions(home)).toHaveLength(1);
    fs.rmSync(f);
    expect(lireSessions(home)).toMatchObject([{ id: 'sess-1', anomalies: [expect.stringContaining('transcript_full')] }]);
  });
});

it('S4: a half written line and a missing agents.json stop nothing', () => {
  const f = ecrireSession(home, 'codex', 'sess-1', [{ dit: 'un' }]);
  fs.appendFileSync(f, '{"type":"response_item","payl');
  expect(lireSessions(home)[0].textes.map((t) => t.texte)).toEqual(['un']);
  expect(sessionsParAgent(home).size).toBe(0);
});

it('S7: the word inside a step\'s sentence is no answer, nor is another answer', () => {
  expect(reponseRendue('I will send it, then answer with the single word MOT', 'MOT')).toBe(false);
  expect(reponseRendue('Wall time: 4 s\nOutput:\nMOT', 'MOT')).toBe(true);
  expect(reponseRendue('un\n\ndeux', 'un\ndeux')).toBe(true);
  expect(reponseRendue('deux', 'un\ndeux')).toBe(false);
  expect(reponseRendue('MOT', '')).toBe(false);
});

it('S7: the live run of 20/12: the worker answered, and what came back to its lead is not that answer', () => {
  poserRunQwen(home);
  const par = sessionsParAgent(home);
  const chef = par.get('mx-qwen-code-lead') ?? [];
  const [tour] = toursDe(par.get('mx-qwen-code-worker') ?? [], [enveloppe('qwen-code lead', 'mx-qwen-code-lead')]);
  expect(tour.reponse).toBe('DMXWBN2WTLEM0');
  const [retour, ...reste] = retoursDe(chef, 'mx-qwen-code-worker');
  expect(reste).toEqual([]);
  expect(retour.texte).toBe('I\'ll send the requested message to the lead.');
  expect(reponseRendue(retour.texte, tour.reponse ?? '')).toBe(false);
});
