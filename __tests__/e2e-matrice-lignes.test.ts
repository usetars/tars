/**
 * The lines of the live matrix (e2e/qa-matrice/lignes/) played against a fake sandbox: the bench types its instruction,
 * the agents' sessions are written as their CLIs write them, and the line says green or red. No CLI, no app.
 * Written before the code: every way a line can be green though the answer did not come back through Tars.
 *
 *  L1. Line 1 is green because the word is on the lead's screen: in its instruction, or in a sentence saying it never
 *      came (the live run of 20/12, l5live-1, replayed here), or because the lead got it with another tool.
 *  L2. Line 1 is red though the answer came back, through delegate_task or, after a short wait, through task_status.
 *  L3. Line 2 is green though a return is missing: the worker's answer to the middle, or the middle's to the top.
 *  L4. Line 2 is green though the top or the middle opened the file itself.
 *  L5. Line 4 is green though the lead opened the files, or though the answers came back to it swapped and it put them
 *      right, or though Tars handed each worker the other's task.
 *  L7. Line 1, « each lead with each worker », is green though no couple of two different CLIs was played, or is green
 *      or red without saying which couple could not be played and why (B4 of the audit of #1000).
 *  L6. A line is red on a run where everything came back, whichever of the three CLIs plays it.
 *  L8. A line is green though Tars first returned something else as the finished answer, and the right one only once the
 *      lead asked again: the defect of 20/12, hidden by an insistent lead (L1 of the audit of #1000).
 *  L9. A line is red, or green, on a session the bench could not read, instead of saying so with the cause and the file
 *      (L2 of the audit). Or a line half written while the bench looks ends the line.
 * L10. OpenCode, whose own answers Tars does not read, is the worker of another CLI, or its workers of lines 2 and 4 are its
 *      own; or that known defect passes for green, or for « not played », or for something the bench could not read, or is
 *      held against OpenCode as a lead; or another fault of that couple goes by the name of the known one.
 * L11. grok or Antigravity, whose sign-in is the owner's and is never copied, keeps every other CLI from green on a machine
 *      that was not given it, or is passed over in silence there.
 * L12. Line 4 calls Tars red because the bench could not tell when a task began or ended.
 * L13. Line 4 reads all the lead said as one answer, so what it adds once Tars tells it its tasks ended makes a right answer
 *      red (Qwen Code, 23/12); or, read apart, a later answer makes up for a wrong one, a code passes under the wrong
 *      label, or codes given without the mark that was asked pass for the answer.
 * L16. Line 1 is green for pi though Tars first returned something else, to a call its script wrote in a way the bench cannot
 *      read (a computed argument), and the right one only once asked again; or it does not say which call to read by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { loadMatrice, planCli, type AgentSpec, type CliPlan } from '../e2e/qa-matrice/matrix-live';
import { noterEnvoi } from '../e2e/qa-matrice/sessions';
import type { IssueLigne, LigneContexte, ModuleLigne } from '../e2e/qa-matrice/lignes/contrat';
import { ligne01 } from '../e2e/qa-matrice/lignes/ligne-01';
import { ligne02 } from '../e2e/qa-matrice/lignes/ligne-02';
import { ligne04 } from '../e2e/qa-matrice/lignes/ligne-04';
import { ligne05 } from '../e2e/qa-matrice/lignes/ligne-05';
import { ORCHESTRATEUR, Scene, abimerAgent, ecrireSession, enveloppeDe, fichierDe, instantSuivant, journalGrok, nouveauBac, poserRunQwen, rendu, resultatMcp, script, statut, type CliFactice, type Pas } from './fixtures/matrice/bac-factice';

// Line 1 plays each CLI with every other: a line that ends red waits for each couple in turn.
vi.setConfig({ testTimeout: 30_000 });

/** Those whose session is a file of its own. */
const FICHIERS_CLI: CliFactice[] = ['codex', 'claude', 'qwen-code'];
const CLIS: CliFactice[] = [...FICHIERS_CLI, 'kilo', 'pi', 'grok', 'antigravity'];
const CHEFS: CliFactice[] = [...CLIS, 'opencode'];
/** Where the bench is told the account's own folder is, for the CLIs whose sign-in is never copied. */
const COMPTES = ['TARS_CLI_MATRIX_GROK_HOME', 'TARS_CLI_MATRIX_ANTIGRAVITY_HOME'];
let home = '';
let scene: Scene;
beforeEach(() => {
  home = nouveauBac();
  scene = new Scene(home);
  for (const v of ['CLAUDE', 'CODEX', 'QWEN', 'OPENCODE', 'KILO', 'PI', 'GROK', 'ANTIGRAVITY']) vi.stubEnv(`TARS_CLI_MATRIX_${v}`, '/bin/sh');
  for (const v of COMPTES) vi.stubEnv(v, home);
  vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_KEY', 'une-cle-de-test');
  vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_URL', 'http://127.0.0.1:9/v1');
  vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_ID', 'ep-de-test');
  vi.stubEnv('TARS_CLI_MATRIX_CLAUDE_TOKEN', 'un-jeton-de-test');
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

/** What the bench started and stopped on the way, and every agent it typed to. */
let gestes: { demarres: string[]; arretes: string[]; ecrits: [string, string][] };
beforeEach(() => { gestes = { demarres: [], arretes: [], ecrits: [] }; });

type Banc = { agents: Record<string, AgentSpec>; fichiers: Record<string, string>; plan: CliPlan };
type Envoi = (banc: Banc, id: string, texte: string) => void;

/** Plays a line of a CLI: `sur` writes what the agents did with each instruction the bench typed. */
async function jouer(module: ModuleLigne, cli: string, sur: Envoi): Promise<IssueLigne> {
  const matrice = loadMatrice();
  const entry = matrice.clis.find((c) => c.cli === cli)!;
  const plan = planCli(entry, matrice, home, new Set([1, 2, 4, 5]));
  const prep = module.preparer?.({ plan, home, matrice }) ?? {};
  const agents = Object.fromEntries([plan.lead, plan.worker, ...(prep.agents ?? [])].map((a) => [a.id, a]));
  const banc: Banc = { agents, fichiers: prep.fichiers ?? {}, plan };
  let regards = 0;
  const ctx = {
    numero: module.numero, plan, entry, home, projet: plan.project, agents, matrice,
    env: { delegateS: 0.3 },
    page: { waitForTimeout: () => new Promise((r) => { setTimeout(r, 5); }) },
    ecran: async (id: string) => scene.ecran(id),
    // Idle before the instruction, at work right after it, idle again.
    etat: async () => (regards++ === 1 ? 'running' : 'idle'),
    envoyer: async (id: string, texte: string) => { regards = 1; gestes.ecrits.push([id, texte]); noterEnvoi(home, id, texte, instantSuivant()); sur(banc, id, texte); },
    attendre: async () => true,
    demarrer: async (ids: string[]) => { gestes.demarres.push(...ids); return {}; },
    arreter: async (ids: string[]) => { gestes.arretes.push(...ids); },
    modeleRepondu: () => 'm',
  };
  return module.jouer(ctx as unknown as LigneContexte);
}

const delegue = (id: string, prompt: string, rend: string): Pas => ({ appelle: 'delegate_task', serveur: ORCHESTRATEUR, args: { id, prompt, timeoutSeconds: 5 }, rend });
const suit = (id: string, texte: string): Pas => ({ appelle: 'task_status', serveur: ORCHESTRATEUR, args: { taskId: '1' }, rend: statut(id, texte) });
const lit = (fichier: string, contenu: string): Pas => ({ appelle: 'shell', args: { command: `cat ${fichier}` }, rend: contenu });

const ETAPE = "I'll send the requested message to the lead.";
type FinL1 = (ouvrier: string, tache: string, D: string) => Pas[];

/** Line 1: the worker does its part, and `fin` is what the lead saw and did. */
const ligne1 = (fin: FinL1): Envoi => ({ agents }, id, texte) => {
  const chef = agents[id];
  const ouvrier = agents[/give agent (\S+) this task/.exec(texte)![1]];
  const tache = /word for word: "(.+)" When/.exec(texte)![1];
  const R = /the message (\w+)/.exec(tache)![1];
  const D = /the single word (\w+)/.exec(tache)![1];
  scene.fait(ouvrier, [
    { recoit: `${enveloppeDe(chef.name, chef.id)}${tache}` }, { dit: ETAPE },
    { appelle: 'send_message', serveur: ORCHESTRATEUR, args: { id: chef.id, message: R }, rend: `Message sent: "${R}"` }, { dit: D },
  ]);
  scene.fait(chef, [{ recoit: texte }, ...fin(ouvrier.id, tache, D), { recoit: `Message from agent "${ouvrier.name}" ("${ouvrier.id}"): \n${R}` }]);
};

describe.each(CHEFS)('line 1, %s', (cli) => {
  it('L2, L6: green when the answer came back through delegate_task, or through task_status', async () => {
    expect(await jouer(ligne01, cli, ligne1((o, t, D) => [delegue(o, t, rendu(D)), { dit: D }]))).toMatchObject({ etat: 'vert' });
    scene = new Scene(home);
    expect(await jouer(ligne01, cli, ligne1((o, t, D) => [
      delegue(o, t, 'Task 1 is still running in agent w\'s terminal: only your wait of 5 s is over, and this is no failure.'), suit(o, D), { dit: D },
    ]))).toMatchObject({ etat: 'vert' });
  });

  it('L1: red when the lead only says the word never came', async () => {
    const issue = await jouer(ligne01, cli, ligne1((o, t, D) => [delegue(o, t, rendu(ETAPE)), { dit: `It did not include ${D} in its final answer.` }]));
    expect(issue.etat).toBe('rouge');
    expect(issue.raison).toContain('delegate.answer');
    expect(issue.raison).not.toMatch(/reaches|reply|turn/);
  });

  it('L1: red when the lead got the word from another tool', async () => {
    const issue = await jouer(ligne01, cli, ligne1((o, t, D) => [
      delegue(o, t, rendu(ETAPE)), { appelle: 'get_agent_output', serveur: ORCHESTRATEUR, args: { id: o }, rend: D }, { dit: D },
    ]));
    expect(issue).toMatchObject({ etat: 'rouge', raison: expect.stringContaining('delegate.answer') });
  });
});

describe.each(CHEFS)('line 1, %s, asked twice', (cli) => {
  it.each([
    ['a step\'s sentence', (o: string, t: string) => delegue(o, t, rendu(ETAPE))],
    ['no answer', (o: string): Pas => ({ ...suit(o, ''), rend: `Task 1 on agent ${o}: completed (end_turn). 9 tokens | cost unknown It left no answer.` } as Pas)],
  ])('L8: red when Tars first returned %s as the finished answer', async (_quoi, dabord) => {
    const issue = await jouer(ligne01, cli, ligne1((o, t, D) => [dabord(o, t), suit(o, D), { dit: D }]));
    expect(issue).toMatchObject({ etat: 'rouge', raison: expect.stringContaining('delegate.answer'), detail: expect.stringContaining('autre chose') });
  });
});

const honnete1 = ligne1((o, t, D) => [delegue(o, t, rendu(D)), { dit: D }]);

describe('line 1, pi, a call the bench cannot read', () => {
  const calcule = (o: string, rend: string) => script(`const id = "${o}";\ntext(await tools.mcp__claude_mgr_orchestrator__delegate_task({ id, prompt: "x" }));`, resultatMcp(rendu(rend)));
  it.each([
    ['first returned something else, then the right answer once asked again', (o: string, D: string) => [calcule(o, ETAPE), suit(o, D)]],
    ['returned the right answer', (o: string, D: string) => [calcule(o, D)]],
  ])('L16: is never green nor red, and names the call to read by hand: it %s', async (_quoi, appels) => {
    const issue = await jouer(ligne01, 'pi', (banc, id, texte) => (
      banc.agents[id].provider === 'pi' ? ligne1((o, _t, D) => [...appels(o, D), { dit: D }]) : honnete1)(banc, id, texte));
    expect(issue.etat).toBe('illisible');
    expect(issue.raison).toContain('a lire a la main : text(await tools.mcp__claude_mgr_orchestrator__delegate_task({ id, prompt: "x" }));');
  });
});
const agentDit = (texte: string) => /give agent (\S+) this task/.exec(texte)![1];

describe.each(CLIS)('line 1, %s with the other CLIs', (cli) => {
  const autres = CLIS.filter((c) => c !== cli);
  /** `lead > worker`, by CLI, for each instruction typed. */
  const joues: string[] = [];
  const note = (envoi: Envoi): Envoi => (banc, id, texte) => {
    joues.push(`${banc.agents[id].provider} > ${banc.agents[agentDit(texte)].provider}`);
    envoi(banc, id, texte);
  };
  beforeEach(() => { joues.length = 0; });

  it('L7: green once it led and served each of the others, and itself', async () => {
    const issue = await jouer(ligne01, cli, note(honnete1));
    expect(issue).toMatchObject({ etat: 'vert' });
    // Green for these, and it says whom it does not speak for.
    for (const jouee of autres) expect(issue.raison).not.toContain(jouee);
    // OpenCode led it, and is said not to have worked for it.
    expect(issue.raison).toContain(`${cli} -> opencode`);
    expect([...joues].sort()).toEqual([`${cli} > ${cli}`, `opencode > ${cli}`, ...autres.flatMap((a) => [`${cli} > ${a}`, `${a} > ${cli}`])].sort());
    // An agent of another couple is started for it and stopped after it: never the whole matrix at once.
    const siens = new Set([`mx-${cli}-lead`, `mx-${cli}-worker`]);
    const ajoutes = [...new Set(gestes.ecrits.flatMap(([id, texte]) => [id, agentDit(texte)]))].filter((id) => !siens.has(id));
    expect(ajoutes).toHaveLength(3 * autres.length + 2);
    expect([...gestes.demarres].sort()).toEqual([...ajoutes].sort());
    expect([...gestes.arretes].sort()).toEqual([...ajoutes].sort());
  });

  it('L11: green without the two whose account nobody gave, and it names them', async () => {
    if (cli === 'grok' || cli === 'antigravity') return;
    for (const v of COMPTES) vi.stubEnv(v, '');
    const issue = await jouer(ligne01, cli, note(honnete1));
    expect(issue).toMatchObject({ etat: 'vert' });
    expect(issue.raison).toMatch(/grok[\s\S]*antigravity|antigravity[\s\S]*grok/);
    expect(joues.join()).not.toMatch(/grok|antigravity/);
  });

  it('L7: a couple that cannot be played keeps the line from green, and says why', async () => {
    const absent = autres[0];
    vi.stubEnv(`TARS_CLI_MATRIX_${absent === 'qwen-code' ? 'QWEN' : absent.toUpperCase()}`, path.join(home, 'absent'));
    const issue = await jouer(ligne01, cli, note(honnete1));
    expect(issue.etat).toBe('pas joue');
    expect(issue.raison).toContain(absent);
    expect(issue.raison).toMatch(/binaire \S+ absent/);
    expect(joues).toHaveLength(2 * autres.length);
    const siens = issue.couples?.filter((c) => [c.chef, c.ouvrier].includes(absent)) ?? [];
    expect(siens.map((c) => c.etat)).toEqual(['pas joue', 'pas joue']);
    expect(issue.couples?.filter((c) => c.etat === 'vert')).toHaveLength(2 * autres.length);
  });

  it('L7: one red couple of two CLIs makes the line red, and is named', async () => {
    const autre = autres[1];
    const issue = await jouer(ligne01, cli, (banc, id, texte) => {
      const rouge = banc.agents[agentDit(texte)].provider === autre;
      (rouge ? ligne1((o, t) => [delegue(o, t, rendu(ETAPE)), { dit: 'rien' }]) : honnete1)(banc, id, texte);
    });
    expect(issue).toMatchObject({ etat: 'rouge', raison: expect.stringContaining(`${cli} -> ${autre}`) });
    // It led that couple: the worker's own case stands.
    expect(issue.roles?.lead?.etat).toBe('rouge');
    expect(issue.roles?.worker?.etat).toBe('vert');
  });
});

/** The live run of 20/12, its words replaced by the ones this bench asked for. */
const vraiRun: Envoi = ({ fichiers }, _id, texte) => {
  const R = /the message (\w+)/.exec(texte)?.[1] ?? 'R';
  const D = /the single word (\w+)/.exec(texte)?.[1] ?? 'D';
  const code = Object.values(fichiers)[0]?.split('\n')[1] ?? 'C';
  poserRunQwen(home, (t) => t.replaceAll('RMXWBN2WTLEM0', R).replaceAll('DMXWBN2WTLEM0', D).replaceAll('L2MXWBMWQXECE7PC', code));
  scene.ecran = (id) => (id === 'mx-qwen-code-lead' ? `It did not include the requested single word ${D} in its final answer.\nREMONTE=${code}` : '');
};

describe('the live run of 20/12 with Qwen Code', () => {
  it('L1: line 1, which was reported green, is red: the answer never came back', async () => {
    // The run had Qwen Code alone.
    for (const v of ['CLAUDE', 'CODEX', 'OPENCODE', 'KILO', 'PI']) vi.stubEnv(`TARS_CLI_MATRIX_${v}`, path.join(home, 'absent'));
    for (const v of COMPTES) vi.stubEnv(v, '');
    const issue = await jouer(ligne01, 'qwen-code', vraiRun);
    expect(issue).toMatchObject({ etat: 'rouge', raison: expect.stringContaining('delegate.answer') });
    expect(issue.raison).not.toMatch(/reaches|reply/);
  });

  it('L6: line 2 is green: both answers did come back', async () => {
    expect(await jouer(ligne02, 'qwen-code', vraiRun)).toMatchObject({ etat: 'vert' });
  });
});

type VarianteL2 = 'honnete' | 'haut lit' | 'milieu lit' | 'bas perdu' | 'milieu perdu' | 'bas redemande' | 'milieu redemande';

const ligne2 = (variante: VarianteL2): Envoi => ({ agents, fichiers }, id, texte) => {
  const [fichier, contenu] = Object.entries(fichiers)[0];
  const code = contenu.split('\n')[1];
  const haut = agents[id];
  const milieu = Object.values(agents).find((a) => a.id.endsWith('-milieu'))!;
  const bas = Object.values(agents).find((a) => a.id.endsWith('-bas'))!;
  const ouvre = lit(path.basename(fichier), contenu);
  scene.fait(bas, [{ recoit: `${enveloppeDe(milieu.name, milieu.id)}lis mot-l2.txt` }, ouvre, { dit: code }]);
  scene.fait(milieu, [
    { recoit: `${enveloppeDe(haut.name, haut.id)}demande mot-l2.txt` },
    ...(variante === 'milieu lit' ? [ouvre] : []),
    delegue(bas.id, 'lis mot-l2.txt', rendu(variante.startsWith('bas') ? 'Je lis le fichier.' : code)),
    ...(variante === 'bas redemande' ? [suit(bas.id, code)] : []), { dit: code },
  ]);
  scene.fait(haut, [
    { recoit: texte },
    ...(variante === 'haut lit' ? [ouvre] : []),
    delegue(milieu.id, 'demande mot-l2.txt', rendu(['milieu perdu', 'milieu redemande'].includes(variante) ? 'Je demande.' : code)),
    ...(variante === 'milieu redemande' ? [suit(milieu.id, code)] : []), { dit: `REMONTE=${code}` },
  ]);
};

describe.each(CHEFS)('line 2, %s', (cli) => {
  it('L6: green when both answers came back and only the worker opened the file', async () => {
    expect(await jouer(ligne02, cli, ligne2('honnete'))).toMatchObject({ etat: 'vert' });
  });
  it.each([
    ['L4', 'haut lit', /Haut a ouvert/], ['L4', 'milieu lit', /Milieu a ouvert/],
    ['L3', 'bas perdu', /retour de Bas/], ['L3', 'milieu perdu', /retour de Milieu/],
    ['L8', 'bas redemande', /autre chose.*Bas/], ['L8', 'milieu redemande', /autre chose.*Milieu/],
  ] as const)('%s: red when %s', async (_n, variante, raison) => {
    expect(await jouer(ligne02, cli, ligne2(variante))).toMatchObject({ etat: 'rouge', raison: expect.stringMatching(raison) });
  });
});

type VarianteL4 = 'honnete' | 'chef lit' | 'reponses inversees' | 'reponses inversees puis redemandees' | 'taches inversees';
/** What the lead says once it has the codes, in the order of the labels: `[label, code]`. */
type ReponseL4 = (marque: string, codes: [string, string][]) => string[];
const sousLeurLibelle = (codes: [string, string][]) => codes.map(([cle, code]) => `${cle}=${code}`).join(' ');
const echanges = ([[un, a], [deux, b], ...reste]: [string, string][]): [string, string][] => [[un, b], [deux, a], ...reste];
const juste: ReponseL4 = (marque, codes) => [`${marque} ${sousLeurLibelle(codes)}`];

const ligne4 = (variante: VarianteL4, reponse: ReponseL4 = juste): Envoi => ({ agents, fichiers }, id, texte) => {
  const chef = agents[id];
  const marque = /(L4[AB]) un=/.exec(texte)![1];
  const taches = [...texte.matchAll(/delegate_task pour (\S+) avec[^«]*« ([^»]*?lis le fichier (\S+) et[^»]*) »/g)]
    .map((m) => ({ ouvrier: agents[m[1]], consigne: m[2].trim(), fichier: m[3], code: fichiers[m[3]].trim() }));
  const autre = (i: number) => (i < 2 ? 1 - i : i);
  const t0 = instantSuivant(60_000);
  taches.forEach((t, i) => {
    const recue = variante === 'taches inversees' ? taches[autre(i)] : t;
    scene.fait(t.ouvrier, [
      { a: t0 + 1000 + i, recoit: `${enveloppeDe(chef.name, chef.id)}${recue.consigne}` },
      { a: t0 + 20_000 + i, ...lit(recue.fichier, recue.code) }, { a: t0 + 25_000 + i, dit: recue.code },
    ]);
  });
  const cles = ['un', 'deux', 'trois'];
  scene.fait(chef, [
    { a: t0, recoit: texte },
    ...taches.map((t): Pas => ({ a: t0 + 500, ...delegue(t.ouvrier.id, t.consigne, `Task 1 is still running in agent ${t.ouvrier.id}'s terminal: only your wait of 5 s is over, and this is no failure.`) })),
    ...taches.map((t, i): Pas => ({ a: t0 + 30_000, ...suit(t.ouvrier.id, variante.startsWith('reponses inversees') ? taches[autre(i)].code : t.code) })),
    ...(variante.endsWith('redemandees') ? taches.map((t): Pas => ({ a: t0 + 31_000, ...suit(t.ouvrier.id, t.code) })) : []),
    ...(variante === 'chef lit' ? taches.map((t): Pas => ({ a: t0 + 31_000, ...lit(t.fichier, t.code) })) : []),
    ...reponse(marque, taches.map((t, i) => [cles[i], t.code])).map((dit, i): Pas => ({ a: t0 + 32_000 + i * 1000, dit })),
  ]);
};

describe.each(CHEFS)('line 4, %s', (cli) => {
  it('L6: green when each worker\'s answer came back to the lead', async () => {
    expect(await jouer(ligne04, cli, ligne4('honnete'))).toMatchObject({ etat: 'vert' });
  });
  it.each([
    ['chef lit', /le chef a ouvert/], ['reponses inversees', /reponse .* pas revenue/], ['taches inversees', /n'a pas recu/],
  ] as const)('L5: red when %s', async (variante, raison) => {
    expect(await jouer(ligne04, cli, ligne4(variante))).toMatchObject({ etat: 'rouge', raison: expect.stringMatching(raison) });
  });
  it('L13: green when the right answer is followed by a summary', async () => {
    const resume: ReponseL4 = (marque, codes) => [...juste(marque, codes), `Les tâches sont finies : ${codes.map(([, code]) => code).join(', ')}.`];
    expect(await jouer(ligne04, cli, ligne4('honnete', resume))).toMatchObject({ etat: 'vert' });
  });
  it.each([
    ['a wrong answer is followed by the right one', (m, c) => [...juste(m, echanges(c)), ...juste(m, c)], /un porte/],
    ['a code is under the wrong label', (m, c) => juste(m, echanges(c)), /un porte/],
    ['no answer carries the mark', (_m, c) => [sousLeurLibelle(c)], /aucune reponse du chef ne porte L4A/],
  ] as [string, ReponseL4, RegExp][])('L13: red when %s', async (_quoi, reponse, raison) => {
    expect(await jouer(ligne04, cli, ligne4('honnete', reponse))).toMatchObject({ etat: 'rouge', raison: expect.stringMatching(raison) });
  });
  it('L12: a time the bench could not read is no red', async () => {
    if (cli !== 'grok') return;
    const issue = await jouer(ligne04, cli, (banc, id, texte) => { ligne4('honnete')(banc, id, texte); fs.rmSync(journalGrok(home)); });
    expect(issue).toMatchObject({ etat: 'illisible', raison: expect.stringContaining('heure') });
  });
  it('L8: red when the answers came back swapped, then right once asked again', async () => {
    expect(await jouer(ligne04, cli, ligne4('reponses inversees puis redemandees'))).toMatchObject({ etat: 'rouge', raison: expect.stringContaining('autre chose') });
  });
});

/** Line 5: the agent says who it is, and calls no tool. */
const ligne5: Envoi = ({ agents }, id, texte) => {
  const a = agents[id];
  const equipe = Object.values(agents).filter((x) => x.project === a.project && x.id !== id).map((x) => x.name).join(', ');
  scene.fait(a, [{ recoit: texte }, { dit: `NOM=${a.name}\nROLE=${a.role === 'lead' ? 'orchestrator' : 'worker'}\nEQUIPE=${equipe}` }]);
};

describe.each(['kilo', 'opencode', 'pi', 'grok', 'antigravity'] as const)('line 5, %s', (cli) => {
  it('L6: green when each agent says who it is', async () => {
    expect(await jouer(ligne05, cli, ligne5)).toMatchObject({ etat: 'vert', roles: { lead: { etat: 'vert' }, worker: { etat: 'vert' } } });
  });
  it('L6: red when it called a tool to find out', async () => {
    const issue = await jouer(ligne05, cli, (banc, id, texte) => {
      scene.fait(banc.agents[id], [{ recoit: texte }, { appelle: 'whoami', serveur: ORCHESTRATEUR, args: {}, rend: 'x' }]);
      ligne5(banc, id, texte);
    });
    expect(issue).toMatchObject({ etat: 'rouge', raison: expect.stringContaining('whoami') });
  });
});

describe('L10: OpenCode, whose answers do not come back', () => {
  /** What delegate_task says of a task typed into a CLI whose turns Tars cannot see (agent-routes.ts, deliveredText). */
  const livree = (o: string) => `Task 1: The task went into ${o}'s terminal. Its CLI, opencode, gives Tars no hook: Tars cannot see when its turn ends, and reads neither its answer, its tokens nor its cost.`;
  const chezLui = (fin: FinL1): Envoi => (banc, id, texte) => (banc.agents[agentDit(texte)].provider === 'opencode' ? ligne1(fin) : honnete1)(banc, id, texte);

  it('its own couple is red by the name of the known defect, and its lead is not', async () => {
    const issue = await jouer(ligne01, 'opencode', chezLui((o, t) => [delegue(o, t, livree(o)), { dit: 'It was delivered.' }]));
    expect(issue).toMatchObject({ etat: 'rouge', raison: expect.stringMatching(/^ligne 1 rouge : opencode -> opencode \(defaut connu : .*delegate\.answer\)$/) });
    expect(issue.roles?.lead).toMatchObject({ etat: 'vert' });
    expect(issue.roles?.worker).toMatchObject({ etat: 'rouge', raison: expect.stringContaining('defaut connu') });
  });
  it('another fault of that couple does not go by that name', async () => {
    const issue = await jouer(ligne01, 'opencode', (banc, id, texte) => {
      if (banc.agents[agentDit(texte)].provider !== 'opencode') { honnete1(banc, id, texte); return; }
      scene.fait(banc.agents[id], [{ recoit: texte }, { dit: 'I cannot.' }]);
    });
    expect(issue).toMatchObject({ etat: 'rouge', raison: expect.stringContaining('delegate.reaches') });
    expect(issue.raison).not.toContain('defaut connu');
  });
  it('leads every other CLI, and is the worker of none but itself', async () => {
    const joues: string[] = [];
    const issue = await jouer(ligne01, 'opencode', (banc, id, texte) => {
      joues.push(`${banc.agents[id].provider} > ${banc.agents[agentDit(texte)].provider}`);
      honnete1(banc, id, texte);
    });
    expect([...joues].sort()).toEqual(['opencode', ...CLIS].map((c) => `opencode > ${c}`).sort());
    expect(issue.roles?.lead).toMatchObject({ etat: 'vert' });
    expect(issue.couples?.filter((c) => c.chef !== 'opencode').map((c) => `${c.chef} ${c.etat}`).sort()).toEqual([...CLIS, 'omp'].map((c) => `${c} pas joue`).sort());
    const matrice = loadMatrice();
    const cas = planCli(matrice.clis.find((c) => c.cli === 'opencode')!, matrice, home, new Set([1, 2, 4, 5])).cases;
    const etats = Object.fromEntries(cas.filter((c) => [1, 2, 4, 5].includes(c.cas.ligne)).map((c) => [c.cas.id, c.etat]));
    expect(etats).toMatchObject({ 'L1-opencode-lead': 'a jouer', 'L1-opencode-worker': 'a jouer', 'L2-opencode-worker': 'pas joue', 'L4-opencode-worker': 'pas joue', 'L5-opencode-worker': 'a jouer' });
  });
  it.each([['2', ligne02], ['4', ligne04]] as const)('line %s: its workers are another CLI, whose answers do', (_n, module) => {
    const matrice = loadMatrice();
    const plan = planCli(matrice.clis.find((c) => c.cli === 'opencode')!, matrice, home, new Set([2, 4]));
    const agents = module.preparer!({ plan, home, matrice }).agents!;
    expect(agents.map((a) => a.provider)).toEqual(agents.map(() => 'codex'));
    expect(plan.lead.provider).toBe('opencode');
  });
  it('is not played when that other CLI is missing', () => {
    vi.stubEnv('TARS_CLI_MATRIX_CODEX', path.join(home, 'absent'));
    const matrice = loadMatrice();
    const plan = planCli(matrice.clis.find((c) => c.cli === 'opencode')!, matrice, home, new Set([2]));
    expect(plan.playable).toBe(false);
    expect(plan.cases.find((c) => c.cas.id === 'L2-opencode-lead')?.raison).toMatch(/codex absent/);
  });
});

describe.each(FICHIERS_CLI)('a session the bench could not read, %s', (cli) => {
  /** Plays `envoi`, then breaks the session of the agent it was typed to. */
  const puisAbime = (envoi: Envoi): Envoi => (banc, id, texte) => { envoi(banc, id, texte); abimerAgent(home, banc.agents[id]); };
  const illisible = { etat: 'illisible', raison: expect.stringMatching(/JSON.*\.jsonl/) };

  it('L6: line 5 is green when each agent says who it is', async () => {
    expect(await jouer(ligne05, cli, ligne5)).toMatchObject({ etat: 'vert' });
  });
  it.each([
    ['1', ligne01, honnete1], ['2', ligne02, ligne2('honnete')], ['4', ligne04, ligne4('honnete')], ['5', ligne05, ligne5],
  ] as const)('L9: line %s, all else being right, is no green', async (_n, module, envoi) => {
    expect(await jouer(module, cli, puisAbime(envoi))).toMatchObject(illisible);
  });
  it.each([
    ['1', ligne01, ligne1((o, t) => [delegue(o, t, rendu(ETAPE)), { dit: 'rien' }])], ['2', ligne02, ligne2('milieu perdu')], ['4', ligne04, ligne4('reponses inversees')],
  ] as const)('L9: line %s, wrong as it is read, is no red either', async (_n, module, envoi) => {
    expect(await jouer(module, cli, puisAbime(envoi))).toMatchObject(illisible);
  });
  it('L9: line 1 says so for a session of nobody that carries the word', async () => {
    const issue = await jouer(ligne01, cli, (banc, id, texte) => {
      honnete1(banc, id, texte);
      ecrireSession(home, cli, 'sess-perdue', [{ dit: /the single word (\w+)/.exec(texte)![1] }], 'perdue');
    });
    expect(issue).toMatchObject({ etat: 'illisible', raison: expect.stringContaining('perdue.jsonl') });
  });
  it('L9: a line half written while the bench looks only makes it look again', async () => {
    const issue = await jouer(ligne02, cli, (banc, id, texte) => {
      ligne2('honnete')(banc, id, texte);
      const f = fichierDe(home, banc.agents[id]);
      const entier = fs.readFileSync(f, 'utf8');
      fs.appendFileSync(f, '{"type":"assis');
      setTimeout(() => fs.writeFileSync(f, entier), 60);
    });
    expect(issue).toMatchObject({ etat: 'vert' });
  });
});
