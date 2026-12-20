/**
 * Le registre des lignes outillees de la matrice 2.1.1 : un module par ligne, sur le contrat de contrat.ts.
 * `cli-matrix.live.spec.ts` charge ce registre et le passe a `runCli`.
 */
import type { ModuleLigne } from './contrat';
import { ligne01 } from './ligne-01';
import { ligne02 } from './ligne-02';
import { ligne09 } from './ligne-09';

export const LIGNES: Record<number, ModuleLigne> = {
  1: ligne01,
  2: ligne02,
  9: ligne09,
};

export const lignesOutillees = (): number[] => Object.keys(LIGNES).map(Number).sort((a, b) => a - b);

export const ligneDe = (numero: number): ModuleLigne | undefined => LIGNES[numero];

export * from './contrat';
export { MODELE_NON_PRUVE, modeleQuiARepondu, preuvesModele } from './modele';
