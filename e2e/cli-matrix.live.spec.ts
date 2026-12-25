import { test, expect, _electron as electron } from '@playwright/test';
import { echecDuRun, loadMatrice, neverGreen } from './qa-matrice/matrix-live';
import { matrixEnv, runCli, selectedClis } from './qa-matrice/matrix-run';
import { relireEssai } from './qa-matrice/rien-de-garde.mjs';

/**
 * Le banc live de la matrice 2.1.1, avec de vraies CLI et de vrais modeles : les cas sont dans e2e/qa-matrice/matrice.json.
 *
 *   npx tsc -p electron/tsconfig.json && (cd mcp-orchestrator && npm run build)
 *   TARS_CLI_MATRIX_LIVE=1 TARS_CLI_MATRIX_CLI=codex npm run e2e:matrix -- e2e/cli-matrix.live.spec.ts
 *
 * TARS_CLI_MATRIX_CLI choisit une CLI, chef et ouvrier ; sans elle, toutes. Les autres variables sont en tete de
 * qa-matrice/matrix-live.ts : l'endpoint et la connexion de claude n'ont pas de valeur par defaut.
 *
 * Quatre lignes sur quinze sont outillees : 1 (chaque chef avec chaque ouvrier, d'une meme CLI et de deux CLI
 * differentes), 2 (trois niveaux), 4 (deux ou trois taches cote a cote) et 5 (le role et l'equipe). Les autres sont
 * « pas joue », avec leur raison. Le banc lit les sessions des huit CLI de la matrice ; grok et antigravity
 * ne se jouent que dans le dossier du compte qu'on lui donne, sans rien en copier.
 *
 * Les lignes 1, 2 et 4 ne sont vertes que si la reponse finale de l'ouvrier est dans le resultat de `delegate_task` ou de
 * `task_status`, chez l'agent qui l'a demandee : lue dans leurs sessions (qa-matrice/sessions.ts), jamais a l'ecran.
 *
 * Une ligne dont le banc n'a pas su lire une session est « illisible », avec la cause et le fichier : ni verte ni rouge.
 *
 * Le test echoue sur une ligne rouge ou illisible, et quand rien n'a ete joue, une fois les artefacts ecrits : values.json,
 * matrix.json, matrix.md, summary.txt, reproduce.txt, screens.txt, agents.json, sessions.json et une copie de chaque session,
 * dans le dossier de sortie de Playwright, les secrets du bac remplaces par <secret>. Le summary.txt a la racine de ce
 * dossier est celui du run entier ; sa premiere ligne nomme les CLI que le run n'a pas verifiees, meme quand il passe.
 *
 * Rien de ce qu'il garde ne porte un jeton (qa-matrice/rien-de-garde.mjs, une regle pour les huit programmes) : ni trace, ni
 * video, ni photo, ni rapport, et l'ecran d'un terminal seulement sans compte prete (grok, antigravity). A la fin, chaque fichier
 * est relu ; celui qui porte un jeton, ou qui ne se relit pas, est efface, et l'essai refuse en disant son seul nom. Ne jamais
 * joindre screens.txt a une PR sans l'avoir regarde : rien n'y masque le nom ou l'adresse du compte qu'une CLI affiche.
 */

// Un run live a toujours un compte ou une cle : ni trace, ni video, ni photo, ou rien ne se masque.
test.use({ trace: 'off', video: 'off', screenshot: 'off' });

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
      if (ligne.etat !== 'vert') expect(ligne.raison.trim(), `${entry.cli} L${ligne.ligne} : raison`).not.toBe('');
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
    expect(echecDuRun(report), 'aucune ligne rouge ou illisible, et au moins une ligne jouee').toBe('');
  });
}

test('live: matrice 2.1.1, au moins une CLI a joue', () => {
  test.skip(!env.live || !!env.cli, 'live, sans TARS_CLI_MATRIX_CLI : une CLI choisie repond deja d\'elle-meme');
  // Un echec plus haut relance le processus et remet ce compte a zero : le run est deja rouge.
  expect(jouees, 'CLI jouees').toBeGreaterThan(0);
});

// Dans ce processus, qui a vu passer chaque valeur, meme celle qu'un renouvellement a remplacee ; apres le dernier fichier que
// Playwright ecrit d'un test. rien-de-garde-run.ts relit encore, une fois tout arrete.
test.afterAll(({}, testInfo) => { if (env.live) relireEssai(testInfo.project.outputDir); });
