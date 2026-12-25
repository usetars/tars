/**
 * Autour de chaque essai avec de vrais programmes (playwright.config.ts) : avant, le temoin est pose et un rapport qui se garde
 * est refuse ; apres, quand plus rien n'ecrit et meme si l'essai a ete tue, tout est relu une derniere fois et les bacs qu'il
 * aurait laisses sont effaces, avec leurs cles.
 *
 * En `.ts` comme les essais : charge en `.mjs`, le module partage ne serait pas le meme pour les deux.
 */
import type { FullConfig } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { apprendreSecrets, fermerEssai, ouvrirEssai, prefixeDesBacs } from './rien-de-garde.mjs';

/** Ceux qui n'ecrivent qu'a l'ecran. Les autres gardent les erreurs et les pieces jointes la ou rien ne les relit. */
const A_L_ECRAN = ['list', 'line', 'dot', 'null'];

export default function ouvrir(config: FullConfig): () => void {
  const gardes = config.reporter.map(([nom]) => nom).filter((nom) => !A_L_ECRAN.includes(nom));
  if (gardes.length) throw new Error(`un essai reel ne garde aucun rapport : ${gardes.join(', ')} (permis : ${A_L_ECRAN.join(', ')})`);
  const dossiers = [...new Set(config.projects.map((p) => p.outputDir))];
  const tmp = os.tmpdir();
  process.env.TARS_CLI_MATRIX_RUN = String(process.pid);
  const prefixe = prefixeDesBacs();
  for (const d of dossiers) ouvrirEssai(d);
  apprendreSecrets();
  return () => {
    apprendreSecrets();
    // Un compte prete n'est dans un bac que par un lien : le lien part, pas ce qu'il montre.
    for (const bac of fs.readdirSync(tmp).filter((n) => n.startsWith(prefixe)).map((n) => path.join(tmp, n))) {
      // Le processus qui avait appris ses jetons est mort avec eux : son bac les a encore.
      apprendreSecrets(bac);
      fs.rmSync(bac, { recursive: true, force: true, maxRetries: 5 });
    }
    const refus = dossiers.flatMap((d) => { try { fermerEssai(d); return []; } catch (err) { return [(err as Error).message]; } });
    if (refus.length) throw new Error(refus.join('\n'));
  };
}
