/**
 * L'empreinte du code qu'un run joue : la machine qui le joue n'a pas toujours le depot git, donc elle ne sait pas toujours
 * quel commit c'est. Deux runs de la meme empreinte ont joue la meme application et le meme banc.
 *
 * Tests : __tests__/e2e-matrice-bilan.test.ts (B8).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Ce qui decide d'un run : l'application, ce qu'elle installe dans les CLI, ses versions, et le banc. */
const JOUE = /^(electron|hooks|mods|src|public|mcp-[^/]+|e2e)$/;
const FICHIERS = ['package.json', 'package-lock.json', 'next.config.ts', 'playwright.config.ts'];
/** Ce qu'une installation, une construction ou un run ecrit dans ces dossiers. */
const PRODUIT = new Set(['node_modules', 'dist', 'report', '__screenshots__', '.DS_Store']);

/** @param {string} repo @returns {string} */
export function empreinteDe(repo) {
  /** @type {string[]} */
  const fichiers = FICHIERS.filter((f) => fs.existsSync(path.join(repo, f)));
  const parcourir = (/** @type {string} */ rel) => {
    for (const e of fs.readdirSync(path.join(repo, rel), { withFileTypes: true })) {
      if (PRODUIT.has(e.name)) continue;
      const f = `${rel}/${e.name}`;
      if (e.isDirectory()) parcourir(f); else if (e.isFile()) fichiers.push(f);
    }
  };
  for (const e of fs.readdirSync(repo, { withFileTypes: true })) if (e.isDirectory() && JOUE.test(e.name)) parcourir(e.name);
  const somme = createHash('sha1');
  for (const f of fichiers.sort()) somme.update(`${f}\0${createHash('sha1').update(fs.readFileSync(path.join(repo, f))).digest('hex')}\n`);
  return somme.digest('hex');
}
