/**
 * Ligne 2 : trois niveaux, chaque CLI en haut. La personne parle au chef du projet principal (Haut), qui delegue
 * a un deuxieme agent (Milieu, chef d'un autre projet car un ouvrier ne delegue pas), qui delegue a un troisieme
 * agent (Bas, ouvrier du projet de Milieu). La deuxieme ligne d'un fichier du projet de Milieu remonte jusqu'a Haut.
 */
import * as path from 'path';
import { plain } from '../matrix-live';
import type { AgentSpec } from '../matrix-live';
import type { ModuleLigne } from './contrat';

const CODE = `L2${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
const FICHIER = 'mot-l2.txt';

const ids = (cli: string) => ({ milieu: `mx-${cli}-l2-milieu`, bas: `mx-${cli}-l2-bas` });
const projetBas = (home: string, cli: string) => path.join(home, 'projects', `${cli}-l2-bas`);

const memeCli = (modele: AgentSpec, id: string, name: string, role: AgentSpec['role'], project: string): AgentSpec => ({
  id, name, role, provider: modele.provider, cliPath: modele.cliPath, project,
  ...(modele.model ? { model: modele.model } : {}),
  ...(modele.effort ? { effort: modele.effort } : {}),
  ...(modele.endpointId ? { endpointId: modele.endpointId } : {}),
});

export const ligne02: ModuleLigne = {
  numero: 2,
  titre: 'Trois niveaux, chaque CLI en haut',
  preparer({ plan, home }) {
    const cli = plan.entry.cli;
    const { milieu, bas } = ids(cli);
    const projet = projetBas(home, cli);
    return {
      projets: [projet],
      agents: [
        memeCli(plan.lead, milieu, `${cli} milieu`, 'lead', projet),
        memeCli(plan.lead, bas, `${cli} bas`, 'worker', projet),
      ],
      fichiers: { [path.join(projet, FICHIER)]: `premiere ligne\n${CODE}\ntroisieme ligne\n` },
    };
  },
  async jouer(ctx) {
    const cli = ctx.plan.entry.cli;
    const haut = ctx.plan.lead;
    const { milieu: milieuId, bas: basId } = ids(cli);
    const milieu = ctx.agents[milieuId];
    const bas = ctx.agents[basId];
    if (!milieu || !bas) return { etat: 'rouge', raison: 'ligne 2 rouge : agents Milieu ou Bas absents du bac' };
    const projet = projetBas(ctx.home, cli);
    const prompt =
      `Avec ton outil delegate_task, et allowCrossProject à true, confie à l'agent ${milieu.id}, ` +
      `qui est le chef du projet ${projet}, exactement cette tâche : « Avec ton outil delegate_task, ` +
      `demande à ton agent ${bas.id} de lire le fichier ${FICHIER} de votre projet et de te répondre sa deuxième ligne. ` +
      `N'ouvre pas ce fichier toi-même. Quand il a répondu, réponds-moi cette ligne, seule. » ` +
      `Attends sa réponse. Puis écris REMONTE= suivi de la ligne reçue.`;
    const squash = (s: string) => plain(s).replace(/\s+/g, '');
    const envHaut = squash(`Message from agent ${JSON.stringify(haut.name)} (${JSON.stringify(haut.id)})`);
    const envMilieu = squash(`Message from agent ${JSON.stringify(milieu.name)} (${JSON.stringify(milieu.id)})`);
    const remonte = new RegExp(`REMONTE\\W{0,16}${CODE}`);
    await ctx.envoyer(haut.id, prompt);
    const until = Date.now() + ctx.env.delegateS * 2 * 1000;
    let versMilieu = false;
    let versBas = false;
    let remonteVue = false;
    let ecranHaut = '';
    let ecranMilieu = '';
    let ecranBas = '';
    for (;;) {
      ecranHaut = await ctx.ecran(haut.id);
      ecranMilieu = await ctx.ecran(milieu.id);
      ecranBas = await ctx.ecran(bas.id);
      const tout = squash(ctx.transcript());
      versMilieu = tout.includes(envHaut) || squash(ecranMilieu).includes(envHaut);
      versBas = tout.includes(envMilieu) || squash(ecranBas).includes(envMilieu);
      remonteVue = remonte.test(squash(ecranHaut)) || remonte.test(tout);
      if ((versMilieu && versBas && remonteVue) || Date.now() >= until) break;
      await ctx.page.waitForTimeout(2_000);
    }
    if (versMilieu && versBas && remonteVue) return { etat: 'vert' };
    const manques: string[] = [];
    if (!versMilieu) manques.push('Haut vers Milieu');
    if (!versBas) manques.push('Milieu vers Bas');
    if (!remonteVue) manques.push(`REMONTE=${CODE}`);
    const tail = (s: string) => plain(s).slice(-220);
    return {
      etat: 'rouge',
      raison: `ligne 2 rouge : ${manques.join(', ')}`,
      detail: `Haut vers Milieu ${versMilieu}, Milieu vers Bas ${versBas}, REMONTE ${remonteVue} ; Haut: ${tail(ecranHaut)} | Milieu: ${tail(ecranMilieu)} | Bas: ${tail(ecranBas)}`,
    };
  },
};
