/**
 * Ligne 2 : trois niveaux, chaque CLI en haut. La personne parle au chef du projet principal (Haut), qui delegue
 * a un deuxieme agent (Milieu, chef d'un autre projet car un ouvrier ne delegue pas), qui delegue a un troisieme
 * agent (Bas, ouvrier du projet de Milieu). La deuxieme ligne d'un fichier du projet de Milieu remonte jusqu'a Haut.
 *
 * Verte si les deux retours sont dans les resultats de `delegate_task` ou `task_status` de celui qui a demande (Bas vers
 * Milieu, Milieu vers Haut), si aucun retour fini n'a rendu autre chose, et si ni Haut ni Milieu n'a ouvert le fichier :
 * sans cela, le mot ne prouve rien. « Illisible » si le banc n'a pas su lire une session des trois.
 */
import * as path from 'path';
import { plain } from '../matrix-live';
import type { AgentSpec } from '../matrix-live';
import { anomaliesDe, direAnomalies, enveloppe, lecturesDe, lireBac, reponseRendue, retoursDe, retoursFaux, toursDe } from '../sessions';
import type { Bac } from '../sessions';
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

/** Ce qui manque pour que la ligne soit verte, d'apres les sessions des trois agents. */
export function jugerTroisNiveaux({ par: sessions }: Bac, haut: AgentSpec, milieu: AgentSpec, bas: AgentSpec, code: string): string[] {
  const chez = (a: AgentSpec) => sessions.get(a.id) ?? [];
  const manques: string[] = [];
  for (const [nom, a] of [['Haut', haut], ['Milieu', milieu], ['Bas', bas]] as const) {
    if (!chez(a).length) manques.push(`aucune session de ${nom} dans agents.json`);
  }
  for (const [nom, a] of [['Haut', haut], ['Milieu', milieu]] as const) {
    const lus = lecturesDe(chez(a), [FICHIER], [code]);
    if (lus.length) manques.push(`${nom} a ouvert ${FICHIER} lui-meme (${lus[0].nom})`);
  }
  const versMilieu = toursDe(chez(milieu), [enveloppe(haut.name, haut.id)]);
  const versBas = toursDe(chez(bas), [enveloppe(milieu.name, milieu.id)]);
  if (!versMilieu.length) manques.push('Haut vers Milieu');
  if (!versBas.length) manques.push('Milieu vers Bas');
  const consigne = toursDe(chez(haut), [milieu.id, FICHIER])[0];
  const revient = (demandeur: AgentSpec, a: AgentSpec, tours: typeof versBas, depuis: number) =>
    retoursDe(chez(demandeur), a.id, depuis).find((r) => tours.some((t) => t.reponse?.includes(code) && reponseRendue(r.texte, t.reponse)));
  const depuisMilieu = versMilieu[0]?.debut ?? Infinity;
  const depuisHaut = consigne?.debut ?? Infinity;
  if (retoursFaux(retoursDe(chez(milieu), bas.id, depuisMilieu), chez(bas)).length) manques.push('Tars a rendu autre chose que la reponse de Bas');
  if (retoursFaux(retoursDe(chez(haut), milieu.id, depuisHaut), chez(milieu)).length) manques.push('Tars a rendu autre chose que la reponse de Milieu');
  if (!revient(milieu, bas, versBas, depuisMilieu)) manques.push('retour de Bas chez Milieu');
  const remonte = revient(haut, milieu, versMilieu, depuisHaut);
  if (!remonte) manques.push('retour de Milieu chez Haut');
  const dit = new RegExp(`REMONTE\\W{0,16}${code}`);
  const apres = remonte?.appel.rangResultat ?? Infinity;
  if (!chez(haut).some((s) => s.textes.some((t) => t.qui === 'assistant' && t.rang > apres && dit.test(t.texte)))) manques.push(`REMONTE=${code}`);
  return manques;
}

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
        memeCli(plan.ouvriers, milieu, `${cli} milieu`, 'lead', projet),
        memeCli(plan.ouvriers, bas, `${cli} bas`, 'worker', projet),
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
    await ctx.envoyer(haut.id, prompt);
    const until = Date.now() + ctx.env.delegateS * 2 * 1000;
    let manques: string[];
    let mal: string;
    for (;;) {
      const bac = lireBac(ctx.home, [CODE]);
      manques = jugerTroisNiveaux(bac, haut, milieu, bas, CODE);
      mal = direAnomalies(anomaliesDe(bac, [haut.id, milieu.id, bas.id]));
      if (!manques.length && !mal) return { etat: 'vert' };
      if (Date.now() >= until || manques.some((m) => m.includes(' a ouvert '))) break;
      await ctx.page.waitForTimeout(2_000);
    }
    if (mal) return { etat: 'illisible', raison: `ligne 2 illisible : ${mal}`, detail: manques.join(', ') };
    const tail = async (id: string) => plain(await ctx.ecran(id)).slice(-220);
    return {
      etat: 'rouge',
      raison: `ligne 2 rouge : ${manques.join(', ')}`,
      detail: `Haut: ${await tail(haut.id)} | Milieu: ${await tail(milieu.id)} | Bas: ${await tail(bas.id)}`,
    };
  },
};
