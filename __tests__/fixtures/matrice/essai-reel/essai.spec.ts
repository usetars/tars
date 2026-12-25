import { test } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { apprendreSecrets, erreurMasquee, prefixeDesBacs, relireEssai } from '../../../../e2e/qa-matrice/rien-de-garde.mjs';

const cas = process.env.ESSAI_CAS;
const valeur = process.env.ESSAI_VALEUR ?? '';

test('un essai', ({}, testInfo) => {
  const garder = (nom: string, v: string | Buffer) => { fs.mkdirSync(testInfo.outputPath(), { recursive: true }); fs.writeFileSync(testInfo.outputPath(nom), v); };
  apprendreSecrets(process.env.ESSAI_BAC);
  if (cas === 'sain') garder('garde.txt', 'rien a cacher');
  if (cas === 'fichier') garder('garde.txt', `avant ${valeur} apres`);
  if (cas === 'image') garder('photo.png', Buffer.from('89504e470d0a1a0a', 'hex'));
  if (cas === 'erreur') throw new Error(`401 pour ${valeur}`);
  if (cas === 'erreur-masquee') throw erreurMasquee(new Error(`401 pour ${valeur}`));
  if (cas === 'tue') {
    garder('garde.txt', valeur);
    const bac = fs.mkdtempSync(path.join(os.tmpdir(), prefixeDesBacs()));
    fs.mkdirSync(path.join(bac, '.tars-private'));
    fs.writeFileSync(path.join(bac, '.tars-private', 'api-token'), valeur);
    fs.writeFileSync(path.join(os.tmpdir(), 'compte-lie.txt'), 'la connexion de quelqu un');
    fs.symlinkSync(path.join(os.tmpdir(), 'compte-lie.txt'), path.join(bac, 'lien'));
    process.kill(process.pid, 'SIGKILL');
  }
});

test.afterAll(({}, testInfo) => relireEssai(testInfo.project.outputDir));
