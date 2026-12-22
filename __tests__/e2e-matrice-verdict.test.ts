/**
 * What the live matrix says of a run (e2e/qa-matrice/matrix-live.ts), and what it refuses. No CLI, no app.
 * Written before the code: every way a run can pass, or say something false, without having proved anything.
 *
 *  V1. A run with a red line exits as a success (B2 of the audit of #1000).
 *  V2. A run where nothing was played exits as a success.
 *  V3. A run where a line is green, and others were not played for a reason, is refused.
 */
import { describe, expect, it } from 'vitest';
import { echecDuRun, type CliReport, type Etat } from '../e2e/qa-matrice/matrix-live';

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
