/**
 * Autour de chaque run reel, matrice ou essai seul (playwright.config.ts) : avant, le temoin est pose et un rapport qui se garde
 * est refuse ; apres, quand plus rien n'ecrit et meme si l'essai a ete tue, tout est relu une derniere fois et les bacs qu'il
 * aurait laisses sont effaces, avec leurs cles. Si ce lanceur est tue lui-meme, le run suivant le fait (reprendreLesArrets).
 *
 * En `.ts` comme les essais : charge en `.mjs`, le module partage ne serait pas le meme pour les deux.
 */
import type { FullConfig } from '@playwright/test';
import { apprendreSecrets, direLesDossiers, effacerLesBacs, fermerEssai, ouvrirEssai, tenirOuverts } from './rien-de-garde.mjs';

/** Ceux qui n'ecrivent qu'a l'ecran. Les autres gardent les erreurs et les pieces jointes la ou rien ne les relit. */
const A_L_ECRAN = ['list', 'line', 'dot', 'null'];

export default function ouvrir(config: FullConfig): () => void {
  const gardes = config.reporter.map(([nom]) => nom).filter((nom) => !A_L_ECRAN.includes(nom));
  if (gardes.length) {
    const refus = `un essai reel ne garde aucun rapport : ${gardes.join(', ')} (permis : ${A_L_ECRAN.join(', ')}). Rien n'est joue. Lance-le avec --reporter=list, sans outil qui ajoute un rapport.`;
    // Dit ici aussi : junit, seul a l'ecran, n'y ecrit que son XML, et l'erreur du lanceur n'y est pas.
    process.stderr.write(`${refus}\n`);
    throw new Error(refus);
  }
  const dossiers = [...new Set(config.projects.map((p) => p.outputDir))];
  const lacher = tenirOuverts(dossiers);
  for (const d of dossiers) ouvrirEssai(d);
  direLesDossiers(dossiers);
  apprendreSecrets();
  return () => {
    apprendreSecrets();
    // Avant de relire : un processus mort avait appris les jetons de son bac, qui les a encore.
    for (const d of dossiers) effacerLesBacs(d);
    const refus = dossiers.flatMap((d) => { try { fermerEssai(d); return []; } catch (err) { return [(err as Error).message]; } });
    lacher();
    if (refus.length) throw new Error(refus.join('\n'));
  };
}
