/**
 * Le registre des lignes outillees de la matrice 2.1.1 : un module par ligne, sur le contrat de contrat.ts.
 * `cli-matrix.live.spec.ts` charge ce registre et le passe a `runCli`.
 */
import type { ModuleLigne } from './contrat';
import { ligne01 } from './ligne-01';
import { ligne02 } from './ligne-02';
import { ligne04 } from './ligne-04';
import { ligne05 } from './ligne-05';

export const LIGNES: Record<number, ModuleLigne> = {
  1: ligne01,
  2: ligne02,
  4: ligne04,
  5: ligne05,
};

export const lignesOutillees = (): number[] => Object.keys(LIGNES).map(Number).sort((a, b) => a - b);

export const ligneDe = (numero: number): ModuleLigne | undefined => LIGNES[numero];

export * from './contrat';
export { MODELE_NON_PRUVE, modeleQuiARepondu, preuvesModele } from './modele';
