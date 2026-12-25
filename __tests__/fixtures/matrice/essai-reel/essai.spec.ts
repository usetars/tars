import { test } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { recordValues, stepShot } from '../../../../e2e/fixture.mjs';
import { apprendreSecrets, erreurMasquee, prefixeDesBacs, suivreBac } from '../../../../e2e/qa-matrice/rien-de-garde.mjs';

const cas = process.env.ESSAI_CAS;
const valeur = process.env.ESSAI_VALEUR ?? '';
const bac = process.env.ESSAI_BAC ?? '';

test('un essai', async ({}, testInfo) => {
  const garder = (nom: string, v: string | Buffer) => { fs.mkdirSync(testInfo.outputPath(), { recursive: true }); fs.writeFileSync(testInfo.outputPath(nom), v); };
  const lier = (dossier: string) => {
    fs.writeFileSync(path.join(os.tmpdir(), 'compte-lie.txt'), 'la connexion de quelqu un');
    fs.symlinkSync(path.join(os.tmpdir(), 'compte-lie.txt'), path.join(dossier, 'lien'));
  };
  if (cas === 'bac-laisse') {
    // Seul son bac sait encore ce jeton : le processus meurt sans l'avoir appris.
    fs.writeFileSync(path.join(testInfo.project.outputDir, 'A-RELIRE.txt'), `BAC : ${bac}\n`, { flag: 'a' });
    lier(bac);
    garder('garde.txt', valeur);
    process.kill(process.pid, 'SIGKILL');
  }
  apprendreSecrets(bac);
  if (cas === 'sain') garder('garde.txt', 'rien a cacher');
  if (cas === 'fichier') garder('garde.txt', `avant ${valeur} apres`);
  if (cas === 'image') garder('photo.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  if (cas === 'erreur') throw new Error(`401 pour ${valeur}`);
  if (cas === 'erreur-masquee') throw erreurMasquee(new Error(`401 pour ${valeur}`));
  if (cas === 'bac-ailleurs') {
    const ailleurs = path.join(os.tmpdir(), 'ailleurs', 'bac');
    fs.mkdirSync(ailleurs, { recursive: true });
    suivreBac(ailleurs)();
  }
  if (cas === 'enregistreurs') {
    const ecran = (texte: string) => ({ evaluate: async () => texte, screenshot: async ({ path: f }: { path: string }) => fs.writeFileSync(f, Buffer.from('89504e470d0a1a0a', 'hex')) });
    await stepShot(ecran('Deux agents au travail') as never, 'etape');
    await stepShot(ecran(`login ${valeur}`) as never, 'jeton');
    recordValues({ reponse: `Bearer ${valeur}` });
    recordValues({ suite: 1 });
  }
  if (cas === 'tue-seul') {
    garder('garde.txt', 'rien qu on sache y trouver');
    process.kill(process.pid, 'SIGKILL');
  }
  if (cas === 'tue') {
    garder('garde.txt', valeur);
    const laisse = fs.mkdtempSync(path.join(os.tmpdir(), prefixeDesBacs()));
    fs.mkdirSync(path.join(laisse, '.tars-private'));
    fs.writeFileSync(path.join(laisse, '.tars-private', 'api-token'), valeur);
    lier(laisse);
    process.kill(process.pid, 'SIGKILL');
  }
});
