/**
 * What the live matrix says of a run (e2e/qa-matrice/matrix-live.ts), and what it refuses. No CLI, no app.
 * Written before the code: every way a run can pass, or say something false, without having proved anything.
 *
 *  V1. A run with a red line exits as a success (B2 of the audit of #1000).
 *  V2. A run where nothing was played exits as a success.
 *  V3. A run where a line is green, and others were not played for a reason, is refused.
 *  V4. A sandbox for two CLIs knows the path of one only, or one endpoint model only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { echecDuRun, loadMatrice, planCli, seedSandbox, type CliReport, type Etat } from '../e2e/qa-matrice/matrix-live';
import { nouveauBac } from './fixtures/matrice/bac-factice';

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
