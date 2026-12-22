import { test, expect, _electron as electron } from '@playwright/test';
import { echecDuRun, loadMatrice, neverGreen } from './qa-matrice/matrix-live';
import { matrixEnv, runCli, selectedClis } from './qa-matrice/matrix-run';

/**
 * Le banc live de la matrice 2.1.1 : les cas sont lus dans e2e/qa-matrice/matrice.json.
 *
 * TARS_CLI_MATRIX_LIVE=1 lance le banc. TARS_CLI_MATRIX_CLI=<cli> filtre sur une seule CLI, comme chef et comme
 * ouvrier. Chaque ligne est rapportee vert, rouge ou pas joue avec sa raison : provider missing, requires mac et la
 * ligne 15 ne sont jamais verts. A l'etape 1b, seule la ligne 1 est outillee ; les lignes 2 a 14 restent pas jouees.
 * Les artefacts du run sont values.json (le tableau par CLI et par ligne, plus le resume), matrix.json, matrix.md,
 * summary.txt et reproduce.txt, dans le dossier de sortie de Playwright.
 */

const env = matrixEnv();
const matrice = loadMatrice();
const entries = env.live ? selectedClis(matrice, env.cli) : matrice.clis.slice(0, 1);

/** Combien de CLI ont ete jouees, quand le run les prend toutes. */
let jouees = 0;

for (const entry of entries) {
  test(`live: matrice 2.1.1, ${entry.cli} (chef et ouvrier)`, async ({}, testInfo) => {
    test.skip(!env.live, 'live: TARS_CLI_MATRIX_LIVE=1 (vraies CLI, vrais modeles)');
    test.setTimeout(env.timeoutMin * 60_000);
    const report = await runCli(electron, entry, matrice, env, testInfo);
    expect(report.cli, 'la CLI du rapport').toBe(entry.cli);
    expect(report.lignes.map((l) => l.ligne), 'toutes les lignes de la matrice').toEqual(matrice.lignes.map((l) => l.ligne));
    for (const ligne of report.lignes) {
      if (ligne.etat === 'pas joue') expect(ligne.raison.trim(), `${entry.cli} L${ligne.ligne} : raison`).not.toBe('');
      const forced = ligne.cas.some((c) => {
        const cas = entry.cas.find((x) => x.id === c.id);
        return cas ? neverGreen(cas, entry) : false;
      });
      if (forced) expect(ligne.etat, `${entry.cli} L${ligne.ligne} : jamais vert`).toBe('pas joue');
    }
    // Les artefacts sont ecrits par runCli, vert ou rouge : le verdict vient apres eux.
    // Sans CLI choisie, une CLI injouable sur cette machine est sautee avec sa raison ; le dernier test veut qu'une au moins ait joue.
    if (report.etat === 'pas joue' && !env.cli) test.skip(true, echecDuRun(report));
    jouees++;
    expect(echecDuRun(report), 'aucune ligne rouge, et au moins une ligne jouee').toBe('');
  });
}

test('live: matrice 2.1.1, au moins une CLI a joue', () => {
  test.skip(!env.live || !!env.cli, 'live, sans TARS_CLI_MATRIX_CLI : une CLI choisie repond deja d\'elle-meme');
  // Un echec plus haut relance le processus et remet ce compte a zero : le run est deja rouge.
  expect(jouees, 'CLI jouees').toBeGreaterThan(0);
});
