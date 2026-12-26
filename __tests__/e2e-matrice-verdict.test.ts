/**
 * What the live matrix says of a run (e2e/qa-matrice/matrix-live.ts), and what it refuses. No CLI, no app.
 * Written before the code: every way a run can pass, or say something false, without having proved anything.
 *
 *  V1. A run with a red line exits as a success (B2 of the audit of #1000).
 *  V2. A run where nothing was played exits as a success.
 *  V3. A run where a line is green, and others were not played for a reason, is refused.
 *  V4. A sandbox for two CLIs knows the path of one only, or one endpoint model only.
 *  V5. Kilo, a provider since #1002, is still said to be missing (N1).
 *  V6. A CLI whose sessions the bench does not read is played: always red, for no fault of Tars (N2).
 *  V7. A secret copied into the sandbox, or made in it, comes out in a file of the run: not only one of the variables,
 *      and wherever it stands in values.json (N6). Or what is no secret is hidden, and the files say nothing.
 *  V8. The bench takes the port of the installed Tars, or one its two proxies take (N7).
 *  V9. The public repository holds an endpoint's address or id, or the bench falls back on one instead of saying which
 *      variable is missing (N8, HQ's decision).
 * V10. A run whose sessions the bench could not read passes, or is told as a red of Tars, or as nothing played.
 * V11. A run that passes does not say what it did not verify: claude without its token, a CLI that was not asked for;
 *      and nothing gives the whole run's count, one file per CLI being all there is.
 * V12. The session nobody could read is the one the run does not keep; or agents.json is not kept, or a secret in them.
 * V13. claude asked to run on the endpoint runs on a subscription, or the other way round; or it is not played for want of
 *      a token it does not use; or its report does not say which of the two was proved; or a mistyped value is taken for no.
 * V14. grok or Antigravity is played without the account it needs, or its sign-in is copied, or its folder is left with the
 *      settings of a Tars that is gone, or removed with the sandbox.
 * V15. The model that answered is told from the matrix, or from an old session, for a CLI whose sessions say it.
 * V16. A sign-in of the home the bench is run from is copied into the sandbox, for a CLI it does not even play.
 * V17. The token of the account lent for grok or Antigravity, made up here, comes out in a file of the run: it is in JSON, in
 *      base64, bare, renewed during the run, or in a file that cannot be read as any of them; or hiding it hides the rest.
 * V18. A run on a lent account keeps what its terminals showed, where a token can be cut by a line's end and pass unseen.
 * V19. A live run, which always has an account or a key, records a trace: no text is hidden in one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CLI_DEF, apprendreSecrets, buildReport, copierSessions, echecDuRun, ecrireTotal, loadMatrice, masquer, planCli, portDuBanc, redactSecrets, rendreComptes, renderSummary, seedSandbox, type CliReport, type Etat, type Update } from '../e2e/qa-matrice/matrix-live';
import { MODELE_NON_PRUVE, modeleQuiARepondu } from '../e2e/qa-matrice/lignes/modele';
import { ecranGarde, matrixEnv, writeDiagnostics } from '../e2e/qa-matrice/matrix-run';
import { abimer, ecrireAgents, ecrireSession, nouveauBac } from './fixtures/matrice/bac-factice';

let home = '';
beforeEach(() => {
  home = nouveauBac();
  for (const v of ['CLAUDE', 'CODEX', 'QWEN']) vi.stubEnv(`TARS_CLI_MATRIX_${v}`, '/bin/sh');
  vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_KEY', 'une-cle-de-test');
  vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_URL', 'http://127.0.0.1:9/v1');
  vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_ID', 'ep-de-test');
  vi.stubEnv('TARS_CLI_MATRIX_CLAUDE_TOKEN', 'un-jeton-de-test');
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

const planDe = (cli: string) => {
  const matrice = loadMatrice();
  return planCli(matrice.clis.find((c) => c.cli === cli)!, matrice, home, new Set([1, 2, 4, 5]));
};
const lu = (...f: string[]) => JSON.parse(fs.readFileSync(path.join(home, ...f), 'utf8'));

const rapport = (etat: Etat, lignes: [number, Etat, string][]): CliReport => ({
  cli: 'codex', nom: 'Codex', etat, raison: etat === 'pas joue' ? 'binaire codex absent' : '',
  lignes: lignes.map(([ligne, e, raison]) => ({ ligne, titre: `titre ${ligne}`, etat: e, raison, modeleRepondu: '', cas: [] })),
});

describe('V16: the sign-ins of whoever runs the bench', () => {
  // The suite's own throwaway home (setup/home-isolation.ts), never the account's.
  const siens = [['.codex', 'auth.json'], ['.qwen', 'settings.json'], ['.claude', '.credentials.json']].map((f) => path.join(...f));
  afterEach(() => { for (const f of siens) fs.rmSync(path.join(os.homedir(), f), { force: true }); });
  it.each(['codex', 'qwen-code', 'claude'])('stay where they are when %s is played', (cli) => {
    for (const f of siens) {
      expect(fs.existsSync(path.join(os.homedir(), f))).toBe(false);
      fs.mkdirSync(path.dirname(path.join(os.homedir(), f)), { recursive: true });
      fs.writeFileSync(path.join(os.homedir(), f), '{"jeton":"celui-du-compte"}');
    }
    seedSandbox(home, planDe(cli));
    const copies = (fs.readdirSync(home, { recursive: true, encoding: 'utf8' })).map((f) => path.join(home, f)).filter((f) => fs.statSync(f).isFile());
    expect(copies.length).toBeGreaterThan(3);
    expect(copies.filter((f) => fs.readFileSync(f, 'utf8').includes('celui-du-compte'))).toEqual([]);
  });
});

describe('what a run ends on', () => {
  it('V1: a red line fails the run, and says which and why', () => {
    const echec = echecDuRun(rapport('rouge', [[1, 'vert', ''], [2, 'rouge', 'retour de Bas chez Milieu'], [3, 'pas joue', 'non outillee']]));
    expect(echec).toContain('L2');
    expect(echec).toContain('retour de Bas chez Milieu');
    expect(echec).not.toMatch(/L1|L3/);
  });
  it('V2: a run where nothing was played fails, and says why', () => {
    expect(echecDuRun(rapport('pas joue', [[1, 'pas joue', 'binaire codex absent']]))).toMatch(/rien n'a ete joue.*binaire codex absent/);
    expect(echecDuRun(rapport('pas joue', []))).not.toBe('');
  });
  it('V3: a green line with others not played passes', () => {
    expect(echecDuRun(rapport('vert', [[1, 'vert', ''], [3, 'pas joue', 'non outillee']]))).toBe('');
  });
});

describe('V10: a run the bench could not read', () => {
  it('fails, and says which line, the cause and the file', () => {
    const echec = echecDuRun(rapport('illisible', [[1, 'vert', ''], [2, 'illisible', 'ligne 2 illisible (x/s.jsonl)']]));
    expect(echec).toMatch(/L2 illisible.*s\.jsonl/);
    expect(echec).not.toMatch(/L1|rouge/);
  });
  it.each([
    ['vert', 'illisible', 'illisible'], ['illisible', 'rouge', 'rouge'], ['pas joue', 'illisible', 'illisible'], ['vert', 'vert', 'vert'],
  ] as const)('%s for the lead and %s for the worker is %s', (chef, ouvrier, attendu) => {
    const plan = planDe('codex');
    const updates = Object.fromEntries(plan.cases.filter((c) => c.cas.ligne === 1)
      .map((c): [string, Update] => [c.cas.id, { etat: c.cas.role === 'lead' ? chef : ouvrier, raison: `raison ${c.cas.role}` }]));
    const r = buildReport(plan, loadMatrice(), updates);
    expect(r.lignes.find((l) => l.ligne === 1)?.etat).toBe(attendu);
    expect(r.etat).toBe(attendu);
    expect(renderSummary([r])).toContain(`${attendu === 'illisible' ? 1 : 0} illisible`);
  });
});

describe('V11: what a run did not verify', () => {
  const sansJeton = 'connexion de claude absente (TARS_CLI_MATRIX_CLAUDE_TOKEN)';
  const codex: CliReport = {
    ...rapport('vert', [[1, 'pas joue', 'couple non joue'], [2, 'vert', '']]),
    couples: [
      { chef: 'codex', ouvrier: 'codex', etat: 'vert', raison: '' }, { chef: 'codex', ouvrier: 'qwen-code', etat: 'vert', raison: '' },
      { chef: 'codex', ouvrier: 'claude', etat: 'pas joue', raison: sansJeton }, { chef: 'kilo', ouvrier: 'codex', etat: 'pas joue', raison: 'sessions de kilo non lues' },
    ],
  };
  const claude: CliReport = { ...rapport('pas joue', [[1, 'pas joue', sansJeton]]), cli: 'claude', nom: 'Claude Code', raison: sansJeton };
  const premiere = (texte: string) => texte.split('\n')[0];

  it('is the first thing its summary says, claude without a token included', () => {
    const tete = premiere(renderSummary([codex]));
    expect(tete).toMatch(/^NON VÉRIFIÉ : /);
    expect(tete).toContain(`claude (${sansJeton})`);
    expect(tete).toContain('kilo (sessions de kilo non lues)');
    expect(tete).not.toMatch(/codex|qwen-code/);
  });
  it('is said for the whole run, with its count, each time a CLI ends', () => {
    const racine = path.join(home, 'run');
    const poser = (r: CliReport) => { fs.mkdirSync(path.join(racine, r.cli), { recursive: true }); fs.writeFileSync(path.join(racine, r.cli, 'matrix.json'), JSON.stringify([r])); };
    const total = () => fs.readFileSync(path.join(racine, 'summary.txt'), 'utf8');
    poser(codex);
    ecrireTotal(racine, ['claude', 'codex', 'qwen-code'], 'codex');
    expect(premiere(total())).toContain(`claude (${sansJeton})`);
    expect(premiere(total())).toMatch(/qwen-code \(.*TARS_CLI_MATRIX_CLI=codex/);
    poser(claude);
    ecrireTotal(racine, ['claude', 'codex'], '');
    expect(total()).toMatch(/total : 1 CLI jouee\(s\) sur 2, 1 vert, 0 rouge, 0 illisible, 2 pas joue/);
    expect(total()).toContain('claude (Claude Code) :');
  });
});

it.each([['grok', 'grok-de-test'], ['antigravity', 'gemini-de-test']] as const)('V15: %s, the model is the one its session names, once it answered', (cli, modele) => {
  expect(modeleQuiARepondu(home, '', cli)).toBe(MODELE_NON_PRUVE);
  ecrireSession(home, cli, 'sess-1', [{ recoit: 'x' }, { dit: 'ok' }]);
  expect(modeleQuiARepondu(home, '', cli)).toBe(modele);
  expect(modeleQuiARepondu(home, '', 'codex')).toBe(MODELE_NON_PRUVE);
});

describe('V12: the sessions a run keeps', () => {
  it('are all of them, the unreadable first of all, with agents.json, their cause and no secret', () => {
    const out = path.join(home, 'sortie');
    ecrireAgents(home, { a: 'sess-a' });
    abimer(ecrireSession(home, 'codex', 'sess-a', [{ dit: 'cle une-cle-de-test' }, { dit: 'fin' }], 'casse'));
    ecrireSession(home, 'claude', 'sess-b', [{ dit: 'a personne' }], 'perdue');
    fs.writeFileSync(path.join(home, '.codex', 'sessions', 'inconnu.jsonl'), '{"autre":"format"}\n');
    copierSessions(home, out);
    const index: { fichier: string; source: string; agent: string | null; anomalies: string[] }[] = JSON.parse(fs.readFileSync(path.join(out, 'sessions.json'), 'utf8'));
    expect(index.map((x) => path.basename(x.source)).sort()).toEqual(['casse.jsonl', 'inconnu.jsonl', 'perdue.jsonl']);
    for (const x of index) expect(fs.readFileSync(path.join(out, x.fichier), 'utf8')).not.toBe('');
    const casse = index.find((x) => x.source.endsWith('casse.jsonl'))!;
    expect(casse).toMatchObject({ agent: 'a', anomalies: [expect.stringContaining('JSON')] });
    expect(fs.readFileSync(path.join(out, casse.fichier), 'utf8')).toMatch(/"payl\n[\s\S]*cle <secret>/);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'agents.json'), 'utf8')).agents[0].id).toBe('a');
  });
  it('an agents.json nobody can read is kept as it is', () => {
    ecrireAgents(home, {});
    fs.writeFileSync(path.join(home, '.tars', 'agents.json'), '{"agents":[');
    copierSessions(home, path.join(home, 'sortie'));
    expect(fs.readFileSync(path.join(home, 'sortie', 'agents.json'), 'utf8')).toBe('{"agents":[');
  });
});

describe('the sandbox of a CLI with the others', () => {
  it.each(['claude', 'codex', 'qwen-code'])('V4: %s, every CLI of its couples has its path, and the endpoint its key', (cli) => {
    const plan = planDe(cli);
    seedSandbox(home, plan, { agents: plan.couples.flatMap((c) => [c.chef, c.ouvrier]) });
    const reglages = lu('.tars', 'app-settings.json');
    expect(reglages.cliPaths).toMatchObject({ claude: expect.any(String), codex: expect.any(String), qwencode: expect.any(String) });
    expect(reglages.inferenceEndpoints).toHaveLength(1);
    const [endpoint] = reglages.inferenceEndpoints;
    expect(Object.keys(lu('.tars-private', 'settings-secrets.json').endpointKeys)).toEqual([endpoint.id]);
    const surEndpoint = lu('.tars', 'agents.json').agents.filter((a: { endpointId?: string }) => a.endpointId);
    expect(surEndpoint.length).toBeGreaterThan(0);
    for (const a of surEndpoint) { expect(a.endpointId).toBe(endpoint.id); expect(endpoint.models).toContain(a.model); }
  });
});

describe('V13: claude on the endpoint, without an account', () => {
  const agentsClaude = (plan: ReturnType<typeof planDe>) => [plan.lead, plan.worker, ...plan.couples.flatMap((c) => [c.chef, c.ouvrier])].filter((a) => a.provider === 'claude');
  it('takes the endpoint and its model, everywhere, and needs no token', () => {
    vi.stubEnv('TARS_CLI_MATRIX_CLAUDE_VIA', 'endpoint');
    vi.stubEnv('TARS_CLI_MATRIX_CLAUDE_TOKEN', '');
    for (const cli of ['claude', 'codex']) {
      const plan = planDe(cli);
      expect(plan.playable, cli).toBe(true);
      const avecCodex = plan.couples.filter((c) => [c.cliChef, c.cliOuvrier].sort().join() === 'claude,codex');
      expect(avecCodex.map((c) => c.raison), cli).toEqual(['', '']);
      for (const a of agentsClaude(plan)) expect(a).toMatchObject({ endpointId: 'ep-de-test', model: loadMatrice().regles.modeleEndpoint });
    }
    expect(planDe('claude').entry.nom).toMatch(/endpoint/);
  });
  it('is not played without the endpoint, and names what is missing', () => {
    vi.stubEnv('TARS_CLI_MATRIX_CLAUDE_VIA', 'endpoint');
    vi.stubEnv('TARS_CLI_MATRIX_ENDPOINT_KEY', '');
    const plan = planDe('claude');
    expect(plan.playable).toBe(false);
    expect(plan.cases.find((c) => c.cas.ligne === 1)?.raison).toContain('TARS_CLI_MATRIX_ENDPOINT_KEY');
  });
  it('never hands the application the subscription as well', () => {
    expect(matrixEnv().claudeToken).toBe('un-jeton-de-test');
    vi.stubEnv('TARS_CLI_MATRIX_CLAUDE_VIA', 'endpoint');
    expect(matrixEnv().claudeToken).toBe('');
  });
  it('unasked, stays on its subscription', () => {
    for (const a of agentsClaude(planDe('claude'))) { expect(a.endpointId).toBeUndefined(); expect(a.model).toMatch(/^claude-/); }
    expect(planDe('claude').entry.nom).not.toMatch(/endpoint/);
  });
  it('a value that is not known is refused', () => {
    vi.stubEnv('TARS_CLI_MATRIX_CLAUDE_VIA', 'endpont');
    expect(() => loadMatrice()).toThrow('endpont');
  });
});

it('V5: Kilo is a CLI of the bench, and is no longer said to be missing', () => {
  expect(CLI_DEF.kilo).toMatchObject({ bin: 'kilo', provider: 'kilo', pathKey: 'kilo' });
  const kilo = loadMatrice().clis.find((c) => c.cli === 'kilo')!;
  expect(JSON.stringify(kilo)).not.toMatch(/missing|fournisseur absent/);
});

it('V6: a CLI whose sessions the bench does not read is not played, and says so', () => {
  vi.stubEnv('TARS_CLI_MATRIX_NOUVELLE', '/bin/sh');
  const matrice = loadMatrice();
  const plan = planCli({ ...matrice.clis.find((c) => c.cli === 'pi')!, cli: 'nouvelle' }, matrice, home, new Set([1, 2, 4, 5]));
  expect(plan.playable).toBe(false);
  for (const c of plan.cases.filter((x) => [1, 2, 4, 5].includes(x.cas.ligne))) {
    expect(c.etat).toBe('pas joue');
    expect(c.raison).toContain('sessions');
  }
});

describe.each([['grok', '.grok', 'config.toml'], ['antigravity', '.gemini', path.join('config', 'mcp_config.json')]])('V14: %s, whose sign-in is the owner\'s', (cli, dossier, reglages) => {
  const variable = `TARS_CLI_MATRIX_${cli.toUpperCase()}_HOME`;
  let compte = '';
  beforeEach(() => {
    vi.stubEnv(`TARS_CLI_MATRIX_${cli.toUpperCase()}`, '/bin/sh');
    compte = path.join(home, 'compte', dossier);
    fs.mkdirSync(path.dirname(path.join(compte, reglages)), { recursive: true });
    fs.writeFileSync(path.join(compte, reglages), 'avant');
  });
  it.each([['not given', ''], ['given a folder that is not there', '/nulle/part']])('%s, is not played, and names the variable', (_quoi, valeur) => {
    vi.stubEnv(variable, valeur);
    const plan = planDe(cli);
    expect(plan.playable).toBe(false);
    for (const c of plan.cases.filter((x) => [1, 2, 4, 5].includes(x.cas.ligne))) expect(c).toMatchObject({ etat: 'pas joue', raison: expect.stringContaining(variable) });
  });
  it('given it, runs in that very folder, copies none of it, and puts its settings back as they were', () => {
    vi.stubEnv(variable, compte);
    const plan = planDe(cli);
    expect(plan.playable).toBe(true);
    const seme = seedSandbox(home, plan);
    expect(fs.realpathSync(path.join(home, dossier))).toBe(fs.realpathSync(compte));
    expect(fs.lstatSync(path.join(home, dossier)).isSymbolicLink()).toBe(true);
    fs.writeFileSync(path.join(home, dossier, reglages), 'ecrit par le Tars du banc');
    const neuf = path.join(compte, cli === 'grok' ? path.join('hooks', 'tars.json') : path.join('config', 'hooks.json'));
    fs.mkdirSync(path.dirname(neuf), { recursive: true });
    fs.writeFileSync(neuf, '{}');
    rendreComptes(seme);
    expect(fs.readFileSync(path.join(compte, reglages), 'utf8')).toBe('avant');
    expect(fs.existsSync(neuf)).toBe(false);
    fs.rmSync(path.join(home, dossier), { recursive: true, force: true });
    expect(fs.existsSync(path.join(compte, reglages))).toBe(true);
  });
  it('is not opened by the run of another CLI alone', () => {
    vi.stubEnv(variable, compte);
    seedSandbox(home, planDe('codex'));
    expect(fs.existsSync(path.join(home, dossier))).toBe(false);
  });
});

describe('V7: what the files of a run hide', () => {
  const ecrire = (f: string, v: unknown) => {
    fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true });
    fs.writeFileSync(path.join(home, f), typeof v === 'string' ? v : JSON.stringify(v));
  };
  const secrets = {
    acces: 'acces-codex-0001', rafraichi: 'rafraichi-codex-0002', compte: 'compte-codex-0003', cle: 'cle-openai-0004',
    qwen: 'cle-qwen-dans-env-0005', fournisseur: 'cle-qwen-fournisseur-0006', tars: 'jeton-tars-0007', endpoint: 'cle-endpoint-0008', claude: 'jeton-claude-0009',
  };
  beforeEach(() => {
    ecrire('.codex/auth.json', { auth_mode: 'chatgpt-abonnement', OPENAI_API_KEY: secrets.cle, tokens: { access_token: secrets.acces, refresh_token: secrets.rafraichi, account_id: secrets.compte } });
    ecrire('.qwen/settings.json', {
      env: { DEEPSEEK_API_KEY: secrets.qwen }, model: { name: 'deepseek-chat-modele' },
      modelProviders: { openai: [{ envKey: 'DEEPSEEK_API_KEY', apiKey: secrets.fournisseur }] },
    });
    ecrire('.claude/.credentials.json', { claudeAiOauth: { accessToken: secrets.claude } });
    ecrire('.tars-private/api-token', `${secrets.tars}\n`);
    ecrire('.tars-private/settings-secrets.json', { endpointKeys: { 'ep-de-test': secrets.endpoint } });
    apprendreSecrets(home);
  });
  it.each(Object.entries(secrets))('%s', (_nom, valeur) => {
    expect(redactSecrets(`avant ${valeur} apres`)).toBe('avant <secret> apres');
    const profond = masquer({ a: [{ b: `x${valeur}y` }], [valeur]: 1, n: 2, nul: null });
    expect(JSON.stringify(profond)).not.toContain(valeur);
    expect(profond).toMatchObject({ a: [{ b: 'x<secret>y' }], n: 2, nul: null });
  });
  it('the key given to the bench', () => {
    expect(JSON.stringify(masquer({ cells: [{ detail: 'une-cle-de-test' }] }))).not.toContain('une-cle-de-test');
  });
  it('and leaves the rest to be read', () => {
    const texte = 'chatgpt-abonnement DEEPSEEK_API_KEY deepseek-chat-modele delegate_task';
    expect(redactSecrets(texte)).toBe(texte);
  });
});

describe.each([['grok', 'auth.json'], ['antigravity', path.join('antigravity-cli', 'antigravity-oauth-token-unified')]])('the account lent for %s', (cli, connexion) => {
  // Made up, and different for each CLI: what the bench has learned stays learned from one test to the next.
  const acces = `acces-${cli}-${'a1b2c3d4'.repeat(6)}`;
  const rafraichi = `rafraichi-${cli}-${'e5f6a7b8'.repeat(6)}`;
  let compte = '';
  const poser = (texte: string) => fs.writeFileSync(path.join(compte, connexion), texte);
  beforeEach(() => {
    compte = path.join(home, `compte-${cli}`);
    fs.mkdirSync(path.dirname(path.join(compte, connexion)), { recursive: true });
    vi.stubEnv(`TARS_CLI_MATRIX_${cli.toUpperCase()}_HOME`, compte);
  });

  it('V17: its tokens are hidden, by the name they have or by what they look like, and the rest is left to be read', () => {
    const autre = `sans-nom-${cli}-${'0f1e2d3c'.repeat(4)}`;
    const lisible = { issuer: 'https://accounts.exemple.invalid/sign-in', email: 'quelqu-un-1234567890@exemple.invalid', expires_at: '2026-12-25T10:00:00.000000Z', user_id: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed' };
    poser(JSON.stringify({ 'https://accounts.exemple.invalid': { key: acces, refresh_token: rafraichi, autre, ...lisible } }));
    expect(redactSecrets(acces)).toBe(acces);
    apprendreSecrets(home);
    for (const v of [acces, rafraichi, autre]) expect(redactSecrets(`avant ${v} apres`)).toBe('avant <secret> apres');
    for (const v of Object.values(lisible)) expect(redactSecrets(v)).toBe(v);
  });
  it('V17: renewed during the run, the old one and the new one are hidden', () => {
    const neuf = `neuf-${cli}-${'9a8b7c6d'.repeat(6)}`;
    poser(JSON.stringify({ access_token: acces }));
    apprendreSecrets(home);
    poser(JSON.stringify({ access_token: neuf }));
    apprendreSecrets(home);
    expect(redactSecrets(`${acces} ${neuf}`)).toBe('<secret> <secret>');
  });
  it('V17: in base64, and bare', () => {
    const cache = `cache-${cli}-${'5a6b7c8d'.repeat(6)}`;
    const nu = `nu-${cli}-${'3c4d5e6f'.repeat(6)}`;
    const code = Buffer.from(JSON.stringify({ token: { access_token: cache } })).toString('base64');
    poser(`go-keyring-base64:${code}\n`);
    apprendreSecrets(home);
    expect(redactSecrets(`${cache} ${code}`)).toBe('<secret> <secret>');
    poser(`${nu}\n`);
    apprendreSecrets(home);
    expect(redactSecrets(nu)).toBe('<secret>');
  });
  it('V18: nothing its terminals showed is kept', async () => {
    const montre = 'ce que montrait le terminal';
    const api = { get: async () => ({ status: 'idle', cliRunning: true }), type: async () => undefined, screen: async () => montre } as unknown as Parameters<typeof writeDiagnostics>[2];
    const out = path.join(home, 'sortie');
    const testInfo = { outputPath: () => out } as unknown as Parameters<typeof writeDiagnostics>[0];
    await writeDiagnostics(testInfo, home, api, ['a']);
    const garde = fs.readFileSync(path.join(out, 'screens.txt'), 'utf8');
    expect(garde).toContain('## a : status idle');
    expect(garde).not.toContain(montre);
    expect(await ecranGarde(api, 'a')).not.toContain(montre);
    vi.stubEnv(`TARS_CLI_MATRIX_${cli.toUpperCase()}_HOME`, '');
    await writeDiagnostics(testInfo, home, api, ['a']);
    expect(fs.readFileSync(path.join(out, 'screens.txt'), 'utf8')).toContain(montre);
    expect(await ecranGarde(api, 'a')).toBe(montre);
  });
});

it.each([
  ['an access token of Google', `ya29.${'aB3_-'.repeat(8)}`], ['a refresh token of Google', `1//${'0gX9_'.repeat(8)}`],
  ['a signed token', `eyJ${'hbGc1'.repeat(5)}.eyJ${'zdWI2'.repeat(5)}.${'c2ln3'.repeat(5)}`], ['a key of xAI', `xai-${'Kq7Zp'.repeat(8)}`],
])('V17: %s nobody taught the bench is hidden by its form', (_quoi, jeton) => {
  expect(redactSecrets(`{"x":"${jeton}"}`)).toBe('{"x":"<secret>"}');
});

it('V19: a live run refuses to be traced, and another file is not stopped by it', () => {
  vi.stubEnv('E2E_TRACE', 'on');
  expect(() => matrixEnv()).not.toThrow();
  vi.stubEnv('TARS_CLI_MATRIX_LIVE', '1');
  expect(() => matrixEnv()).toThrow('E2E_TRACE');
  vi.stubEnv('E2E_TRACE', '');
  expect(() => matrixEnv()).not.toThrow();
});

describe('V8: the port of the bench', () => {
  it.each(['31415', '31413', '31414', '31416', '31417', '0', '80', '70000', 'abc', '31425.5'])('%s is refused', (p) => {
    expect(() => portDuBanc(p, '31426')).toThrow(p);
  });
  it('another is taken, and the default when none is given', () => {
    expect(portDuBanc('31500', '31426')).toBe('31500');
    expect(portDuBanc('', '31426')).toBe('31426');
  });
  it('a default moved onto the installed Tars is refused too', () => {
    expect(() => portDuBanc('', '31415')).toThrow('31415');
  });
});

describe('V9: the endpoint is given by its variables, and by nothing else', () => {
  it('no address and no id in the bench', () => {
    const fichiers = [path.resolve('e2e', 'cli-matrix.live.spec.ts')];
    const parcourir = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) parcourir(path.join(d, e.name));
        else fichiers.push(path.join(d, e.name));
      }
    };
    parcourir(path.resolve('e2e', 'qa-matrice'));
    expect(fichiers.length).toBeGreaterThan(8);
    for (const f of fichiers) {
      const texte = fs.readFileSync(f, 'utf8');
      expect(texte.match(/\bep-[0-9a-f]{6}\b/g), f).toBeNull();
      // The machine's own loopback is no address of ours.
      expect(texte.match(/https?:\/\/(?!127\.0\.0\.1|localhost)[\w-]+\.[\w.-]+/g), f).toBeNull();
    }
  });
  it.each(['TARS_CLI_MATRIX_ENDPOINT_URL', 'TARS_CLI_MATRIX_ENDPOINT_ID', 'TARS_CLI_MATRIX_ENDPOINT_KEY'])('without %s, codex and qwen are not played, and it is named', (nom) => {
    vi.stubEnv(nom, '');
    for (const cli of ['codex', 'qwen-code']) {
      const plan = planDe(cli);
      expect(plan.playable, cli).toBe(false);
      expect(plan.cases.find((c) => c.cas.ligne === 1)?.raison).toContain(nom);
    }
    const claude = planDe('claude');
    expect(claude.playable).toBe(true);
    const avecCodex = claude.couples.filter((c) => c.cliChef === 'codex' || c.cliOuvrier === 'codex');
    expect(avecCodex.map((c) => c.raison)).toEqual([expect.stringContaining(nom), expect.stringContaining(nom)]);
  });
  it('the agents and the settings take the id and the address given', () => {
    const plan = planDe('codex');
    seedSandbox(home, plan, {});
    expect(plan.lead.endpointId).toBe('ep-de-test');
    expect(lu('.tars', 'app-settings.json').inferenceEndpoints[0]).toMatchObject({ id: 'ep-de-test', baseUrl: 'http://127.0.0.1:9/v1' });
  });
});
