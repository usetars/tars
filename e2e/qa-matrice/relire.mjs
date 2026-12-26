#!/usr/bin/env node
/**
 * La regle de ./rien-de-garde.mjs autour d'un banc qui n'est pas celui de Playwright, sans rien y changer :
 *
 *   node e2e/qa-matrice/relire.mjs <dossier de sortie> <dossier personnel du bac> [-- <commande du banc> ...]
 *
 * Les connexions de ce bac sont apprises avant, pendant et apres la commande, en memoire ; puis tout ce que le dossier de
 * sortie garde est relu. Sans commande, il est relu tel quel : un jeton renouvele depuis ne se reconnait alors qu'a sa forme.
 *
 * Le dossier de sortie est neuf, vide, ou porte la preuve qu'un essai l'a ouvert (sansPreuve) : tout autre est refuse, ou qu'il
 * soit. Relire sans commande demande cette preuve.
 *
 * Code : 4, l'essai est refuse ; 2, ces dossiers ne conviennent pas, rien n'a ete lu ni efface ; sinon celui de la commande.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fermerEssai, nonOuvrable, ouvrirEssai, reprendreLesArrets, sansPreuve, surveiller, tenirOuverts } from './rien-de-garde.mjs';

const args = process.argv.slice(2);
const coupe = args.indexOf('--');
const [dossier, bac, ...trop] = coupe < 0 ? args : args.slice(0, coupe);
const commande = coupe < 0 ? [] : args.slice(coupe + 1);
const non = (/** @type {string} */ pourquoi) => { console.error(`REFUS, rien n'a ete lu ni efface : ${pourquoi}`); process.exit(2); };

if (!dossier || !bac || trop.length || (coupe >= 0 && !commande.length)) non('node e2e/qa-matrice/relire.mjs <dossier de sortie> <dossier personnel du bac> [-- <commande> ...]');
if (!fs.statSync(bac, { throwIfNoEntry: false })?.isDirectory()) non('le dossier personnel du bac n\'est pas la');
const pourquoi = commande.length ? nonOuvrable(dossier) : sansPreuve(dossier);
if (pourquoi) non(pourquoi);
// Ce qui n'est pas du texte y est efface : jamais un dossier qui en contient d'autres que l'essai.
const sortie = fs.existsSync(dossier) ? fs.realpathSync(dossier) : path.resolve(dossier);
for (const [quoi, d] of [['le dossier personnel', os.homedir()], ['le bac', bac], ['le dossier de travail', process.cwd()]]) {
  const rel = path.relative(sortie, fs.realpathSync(d));
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) non(`le dossier de sortie contient ${quoi}`);
}

const DEPOT = fileURLToPath(new URL('../..', import.meta.url));
reprendreLesArrets(DEPOT);
const lacher = tenirOuverts([sortie], DEPOT);
ouvrirEssai(sortie);
const finir = surveiller(bac);
const code = commande.length ? await new Promise((fini) => {
  const p = spawn(commande[0], commande.slice(1), { stdio: 'inherit' });
  // Un arret demande au banc le laisse finir ; la relecture suit.
  for (const s of /** @type {const} */ (['SIGINT', 'SIGTERM'])) process.on(s, () => p.kill(s));
  p.on('error', () => { console.error('la commande du banc ne demarre pas'); fini(2); });
  p.on('close', (c) => fini(c ?? 1));
}) : 0;
finir();
let refus = '';
try { fermerEssai(sortie); } catch (err) { refus = (/** @type {Error} */ (err)).message; }
lacher();
if (refus) console.error(refus);
process.exit(refus ? 4 : code);
