#!/usr/bin/env node
/**
 * `npm run e2e:matrix:real` : toute la matrice reelle, d'une seule commande. Elle joue ce que cette machine peut jouer, puis
 * juge ; elle echoue tant qu'une ligne n'est pas verte, et dit pourquoi pour chacune.
 *
 *   npm run e2e:matrix:real                              joue ici, et juge
 *   npm run e2e:matrix:real -- --read <dossier> [...]    juge ensemble des runs deja faits de cette version, sans rien jouer
 *
 * Deux parties : les regles que chaque CLI lit (qa-matrice/regles-lues/), puis le banc live (cli-matrix.live.spec.ts), dont
 * les variables disent quels comptes et quel endpoint il recoit (qa-matrice/matrix-live.ts). Sans l'une d'elles, ses lignes
 * sont « pas joue ». Le verdict (qa-matrice/bilan.mjs) est aussi ecrit dans verdict.txt, a cote du run.
 *
 * Le verdict vaut pour le commit extrait ici : chaque run note l'empreinte du code qu'il a joue (qa-matrice/empreinte.mjs), et
 * un run d'un autre code est refuse. Il suffit donc de rapporter ici le dossier d'un run joue sur une autre machine.
 *
 * Un essai ou un fichier porte un jeton, ou qui n'a pas ete relu en entier, est refuse et jamais juge (qa-matrice/rien-de-garde.mjs).
 *
 * Un run lourd : `tars-slot run --label "matrice reelle" -- npm run e2e:matrix:real`.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmCommand } from '../scripts/npm-command.mjs';
import { bilanDe, direBilan } from './qa-matrice/bilan.mjs';
import { empreinteDe } from './qa-matrice/empreinte.mjs';
import { apprendreSecrets, fermerEssai, ouvrirEssai, redactSecrets, refusDe, reprendreLesArrets, tenirOuverts } from './qa-matrice/rien-de-garde.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const BANC = path.join(REPO, 'e2e', 'qa-matrice');
const lireJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const git = (...args) => { try { return execFileSync('git', ['-C', REPO, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return undefined; } };

/** Les fichiers de ce nom sous un dossier de run. */
const chercher = (dossier, nom) => fs.readdirSync(dossier, { recursive: true, encoding: 'utf8' }).filter((f) => path.basename(f) === nom).map((f) => path.join(dossier, f));

/** Un run tel qu'il est sur le disque : le code joue, ce que le banc a dit de chaque CLI, et les regles lues. */
function lireRun(dossier) {
  const [fiche] = chercher(dossier, 'run.json');
  const [regles] = chercher(dossier, 'regles.json');
  return { nom: path.basename(path.resolve(dossier)), code: fiche ? lireJson(fiche).code : '', rapports: chercher(dossier, 'matrix.json').flatMap(lireJson), ...(regles ? { regles: lireJson(regles) } : {}) };
}

/** Lance une etape, sa sortie sous les yeux ; son echec se lit dans le verdict, sauf quand rien ne peut suivre. */
function etape(titre, commande, args, env = {}) {
  console.log(`\n== ${titre}`);
  const { status, error } = spawnSync(commande, args, { cwd: REPO, stdio: 'inherit', env: { ...process.env, ...env } });
  if (error) console.error(String(error));
  return status ?? 1;
}

function jouer() {
  const dossier = path.join(REPO, 'test-results', 'matrice-reelle', new Date().toISOString().replace(/[:.]/g, '-'));
  reprendreLesArrets(REPO);
  const lacher = tenirOuverts([dossier], REPO);
  ouvrirEssai(dossier);
  apprendreSecrets();
  fs.writeFileSync(path.join(dossier, 'run.json'), JSON.stringify({ code: version.code, commit: version.commit, machine: process.platform }, null, 2));
  const npm = (...args) => npmCommand('npm', args);
  const npx = npmCommand('npx', ['tsc', '-p', 'electron/tsconfig.json']);
  const serveurs = fs.readdirSync(REPO).filter((d) => /^mcp-/.test(d) && fs.existsSync(path.join(REPO, d, 'package.json')));
  const constructions = [['le processus principal', npx], ...serveurs.map((d) => [d, npm('--prefix', d, 'run', 'build')])];
  for (const [quoi, { command, args }] of constructions) {
    if (etape(`construction : ${quoi}`, command, args)) { console.error(`${quoi} ne se construit pas : rien n'est joue.`); process.exit(1); }
  }
  etape('les regles que chaque CLI lit', process.execPath, [path.join(BANC, 'regles-lues', 'mesure.mjs'), path.join(dossier, 'regles.json')]);
  // Playwright vide son dossier de sortie : il a le sien.
  etape('le banc live', process.execPath, [path.join(REPO, 'e2e', 'matrix.mjs'), 'e2e/cli-matrix.live.spec.ts'], { TARS_CLI_MATRIX_LIVE: '1', E2E_RUN_DIR: path.join(dossier, 'live') });
  // S'il a ete tue, personne n'a relu les siens.
  reprendreLesArrets(REPO);
  // Playwright a relu ses fichiers ; ceux d'ici, et les siens encore, avec ce que les comptes portent maintenant.
  apprendreSecrets();
  try { fermerEssai(dossier); } catch { /* dit plus bas, avec les runs qu'on nous donne */ }
  lacher();
  return dossier;
}

const [mode, ...dossiers] = process.argv.slice(2);
if (mode !== undefined && (mode !== '--read' || !dossiers.length)) {
  console.error('usage : npm run e2e:matrix:real [-- --read <dossier de run> [...]]');
  process.exit(2);
}
// Lue avant de jouer : c'est le code qui part.
const version = { code: empreinteDe(REPO), commit: git('rev-parse', 'HEAD') ?? '', modifiee: !!git('status', '--porcelain') };
const runs = mode ? dossiers : [jouer()];
const refus = runs.map((d) => refusDe(d)).filter(Boolean);
if (refus.length) {
  console.error(refus.join('\n'));
  process.exit(1);
}
const bilan = bilanDe({ matrice: lireJson(path.join(BANC, 'matrice.json')), attendus: lireJson(path.join(BANC, 'regles-lues', 'attendu.json')), version, runs: runs.map(lireRun) });
const texte = redactSecrets(direBilan(bilan));
if (!mode) fs.writeFileSync(path.join(runs[0], 'verdict.txt'), texte);
console.log(`\n${texte}${mode ? '' : `run : ${path.relative(REPO, runs[0])}\n`}`);
process.exit(bilan.prouve ? 0 : 1);
