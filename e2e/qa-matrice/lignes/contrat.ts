/**
 * Le contrat des lignes de la matrice 2.1.1 : un fichier par ligne dans ce dossier, tous sur cette interface.
 *
 * Une ligne se declare avec `ModuleLigne` et s'enregistre dans `index.ts`. Le banc (`cli-matrix.live.spec.ts` ->
 * `runCli`) charge les modules, semant le bac avec `preparer()` avant l'ouverture de l'application, puis appelle
 * `jouer()` pour chaque ligne outillee. Une ligne rend une `IssueLigne` : vert, rouge ou pas joue, avec sa raison.
 *
 * Le champ `modeleRepondu` du rapport n'est jamais rempli par une ligne ni lu dans la configuration : le banc le lit
 * dans le journal du relais (`TARS_CLI_MATRIX_RELAY_JOURNAL`) ou dans les sessions JSONL des CLI du bac.
 */
import type { Page } from '@playwright/test';
import type { AgentSpec, CliEntry, CliPlan, CoupleState, Etat, Matrice } from '../matrix-live';
import type { AgentView, MatrixEnv } from '../matrix-run';

export type CellName = 'delegate.reaches' | 'delegate.answer' | 'turn' | 'reply';
/** Une cellule de la ligne 1, pour un couple chef et ouvrier. */
export type CellCheck = { couple: string; name: CellName; green: boolean; detail: string };

export type LigneApi = {
  get(id: string): Promise<AgentView | null>;
  type(id: string, input: string): Promise<unknown>;
  screen(id: string): Promise<string>;
};

export type LigneContexte = {
  /** Le numero de la ligne, de 1 a 15. */
  numero: number;
  page: Page;
  api: LigneApi;
  plan: CliPlan;
  entry: CliEntry;
  env: MatrixEnv;
  home: string;
  /** Le dossier du projet principal de la CLI (`plan.project`). */
  projet: string;
  /** Tous les agents semes dans le bac, par id : plan.lead, plan.worker et ceux de preparer(). */
  agents: Record<string, AgentSpec>;
  /** L'ecran d'un agent, sans codes couleur : pour le detail d'un rouge, jamais comme preuve (../sessions.ts en donne). */
  ecran(id: string): Promise<string>;
  /** L'etat d'un agent : idle, running, stopped, error, ou vide s'il est introuvable. */
  etat(id: string): Promise<string>;
  /** Envoie une consigne dans le terminal d'un agent : la frappe, 800 ms, puis Entree. */
  envoyer(id: string, texte: string): Promise<void>;
  /** Demarre des agents `differe` et attend leur ecran ; rend, par id, pourquoi ceux qui manquent n'ont pas demarre. */
  demarrer(ids: string[]): Promise<Record<string, string>>;
  /** Arrete des agents, pour rendre leur memoire a la machine. */
  arreter(ids: string[]): Promise<void>;
  /** Attend qu'une condition soit vraie, un regard toutes les 2 s ; vrai si atteinte avant le delai. */
  attendre(condition: () => Promise<boolean> | boolean, delaiMs: number): Promise<boolean>;
  /** Le modele qui a vraiment repondu, lu dans les journaux des CLI ou du relais, jamais dans la configuration. */
  modeleRepondu(): string;
};

export type PreparationLigne = {
  /** Agents ajoutes au bac avant l'ouverture ; un id egal a plan.lead.id ou plan.worker.id remplace cet agent. */
  agents?: AgentSpec[];
  /** Dossiers de projets crees et declares en plus de plan.project. */
  projets?: string[];
  /** Fichiers ecrits avant l'ouverture, chemin absolu vers contenu. */
  fichiers?: Record<string, string>;
};

export type IssueRole = { etat: Etat; raison?: string; detail?: string };

export type IssueLigne = {
  etat: Etat;
  raison?: string;
  detail?: string;
  /** Par defaut l'issue vaut pour les deux cas (lead et worker) de la ligne. */
  roles?: Partial<Record<'lead' | 'worker', IssueRole>>;
  /** Les cellules detaillees de la ligne 1, ecrites dans values.json. */
  cellules?: CellCheck[];
  /** Les couples de la ligne 1, joues ou non. */
  couples?: CoupleState[];
};

export type ModuleLigne = {
  numero: number;
  titre: string;
  /** Ce que la ligne ajoute au bac (agents, projets, fichiers), avant l'ouverture de l'application. */
  preparer?(contexte: { plan: CliPlan; home: string; matrice: Matrice }): PreparationLigne;
  /** Joue la ligne et rend son issue. */
  jouer(ctx: LigneContexte): Promise<IssueLigne>;
};
