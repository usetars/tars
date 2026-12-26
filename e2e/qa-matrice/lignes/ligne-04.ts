/**
 * Ligne 4 : deux ou trois taches cote a cote. Le chef du projet principal confie d'abord deux taches a deux
 * ouvriers differents, puis trois taches a trois ouvriers differents, sans attendre la premiere reponse avant de
 * lancer la suivante. Chaque ouvrier ne lit que son fichier et ne repond que son code ; le chef rend chaque code
 * sous le bon libelle.
 *
 * Verte si les taches se chevauchent, si chaque ouvrier a recu la sienne et rendu son code, si ce code est revenu au
 * chef dans le resultat de `delegate_task` ou `task_status` de cet ouvrier, sans qu'un retour fini ait rendu autre chose,
 * et si le chef n'a ouvert aucun fichier. La reponse du chef est son premier message qui porte la marque demandee, lu
 * seul : juste, le resume qui la suit ne la gate pas ; fausse, une autre ne la rattrape pas. « Illisible » si le banc n'a
 * pas su lire une session du chef ou d'un ouvrier.
 */
import * as path from 'path';
import { plain } from '../matrix-live';
import type { AgentSpec } from '../matrix-live';
import { anomaliesDe, direAnomalies, enveloppe, lecturesDe, lireBac, reponseRendue, retoursDe, retoursFaux, toursDe } from '../sessions';
import type { Bac } from '../sessions';
import type { IssueLigne, ModuleLigne } from './contrat';

const STAMP = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
const CODES = {
  p1un: `L4P1U${STAMP}`,
  p1deux: `L4P1D${STAMP}`,
  p2un: `L4P2U${STAMP}`,
  p2deux: `L4P2D${STAMP}`,
  p2trois: `L4P2T${STAMP}`,
};
const FICHIERS = {
  p1un: 'l4-p1-un.txt',
  p1deux: 'l4-p1-deux.txt',
  p2un: 'l4-p2-un.txt',
  p2deux: 'l4-p2-deux.txt',
  p2trois: 'l4-p2-trois.txt',
};
type Cle = 'un' | 'deux' | 'trois';
type Phase = 'p1' | 'p2';
const MARQUEUR: Record<Phase, string> = { p1: 'L4A', p2: 'L4B' };
const CODES_PHASE: Record<Phase, Partial<Record<Cle, string>>> = {
  p1: { un: CODES.p1un, deux: CODES.p1deux },
  p2: { un: CODES.p2un, deux: CODES.p2deux, trois: CODES.p2trois },
};
const FICHIERS_PHASE: Record<Phase, Partial<Record<Cle, string>>> = {
  p1: { un: FICHIERS.p1un, deux: FICHIERS.p1deux },
  p2: { un: FICHIERS.p2un, deux: FICHIERS.p2deux, trois: FICHIERS.p2trois },
};

const ids = (cli: string) => ({ un: `mx-${cli}-l4-un`, deux: `mx-${cli}-l4-deux`, trois: `mx-${cli}-l4-trois` });

const memeCli = (modele: AgentSpec, id: string, name: string, role: AgentSpec['role'], project: string): AgentSpec => ({
  id, name, role, provider: modele.provider, cliPath: modele.cliPath, project,
  ...(modele.model ? { model: modele.model } : {}),
  ...(modele.effort ? { effort: modele.effort } : {}),
  ...(modele.endpointId ? { endpointId: modele.endpointId } : {}),
});

type Tache = { cle: Cle; worker: string; fichier: string; code: string };
type Bilan = { ok: boolean; manques: string[]; detail: string; mal?: string };

/** Ce qui ne va pas dans la reponse du chef : un code absent, ou sous un autre libelle que le sien. */
function codesMalRendus(reponse: string, taches: Tache[]): string[] {
  const manques = taches.filter((t) => !reponse.includes(t.code)).map((t) => `le chef n'a pas rendu ${t.cle}`);
  const etiquettes = [...reponse.matchAll(/(?:^|[^a-zA-Z])(un|deux|trois)\s*[*_`]*\s*[:=]/gi)];
  let etiquetteVue = false;
  for (const [i, m] of etiquettes.entries()) {
    const cle = m[1].toLowerCase() as Cle;
    const t = taches.find((x) => x.cle === cle);
    if (!t) continue;
    etiquetteVue = true;
    const segment = reponse.slice(m.index + m[0].length, etiquettes[i + 1]?.index);
    if (!segment.includes(t.code)) manques.push(`${cle} n'a pas ${t.code}`);
    for (const autre of taches) {
      if (autre.cle !== cle && segment.includes(autre.code)) manques.push(`${cle} porte ${autre.code}`);
    }
  }
  if (!etiquetteVue) {
    for (const t of taches) {
      const occurrences = reponse.split(t.code).length - 1;
      if (occurrences !== 1) manques.push(`code ${t.cle} vu ${occurrences} fois`);
    }
  }
  return manques;
}

/** Une phase, d'apres les sessions du chef et de chaque ouvrier. */
export function verifierPhase({ par: sessions }: Bac, chef: AgentSpec, phase: Phase, taches: Tache[]): Bilan {
  const marqueur = MARQUEUR[phase];
  const chezChef = sessions.get(chef.id) ?? [];
  const consigne = toursDe(chezChef, [marqueur])[0];
  if (!consigne) return { ok: false, manques: [`consigne ${marqueur} absente de la session du chef`], detail: '' };
  const manques: string[] = [];
  const textesChef = consigne.session.textes.filter((t) => t.qui === 'assistant' && !t.lateral && t.rang > consigne.debut).map((t) => t.texte);
  // Jugee seule : ce que le chef ecrit ensuite, au retour d'un avis de Tars, ne la corrige ni ne la gate.
  const jugee = textesChef.map(plain).find((t) => t.includes(marqueur));
  if (jugee === undefined) manques.push(`aucune reponse du chef ne porte ${marqueur}`);
  else manques.push(...codesMalRendus(jugee, taches));

  const fenetres: { debut: number; fin: number }[] = [];
  const sansHeure: string[] = [];
  for (const t of taches) {
    const chezLui = sessions.get(t.worker) ?? [];
    const retours = retoursDe(chezChef, t.worker, consigne.debut);
    if (retoursFaux(retours, chezLui).length) manques.push(`Tars a rendu autre chose que la reponse de ${t.worker}`);
    const recus = toursDe(chezLui, [enveloppe(chef.name, chef.id), t.fichier]);
    if (!recus.length) {
      manques.push(`${t.worker} n'a pas recu ${path.basename(t.fichier)}`);
      continue;
    }
    const fini = recus.find((r) => r.reponse?.includes(t.code));
    if (!fini) {
      manques.push(`${t.worker} n'a pas repondu ${t.code}`);
      continue;
    }
    for (const autre of taches) {
      if (autre.cle !== t.cle && fini.reponse?.includes(autre.code)) manques.push(`${t.worker} a repondu ${autre.code}`);
    }
    if (!retours.some((r) => reponseRendue(r.texte, fini.reponse ?? ''))) {
      manques.push(`reponse de ${t.worker} pas revenue au chef par delegate_task ou task_status`);
    }
    if (Number.isFinite(fini.tsDebut) && Number.isFinite(fini.tsReponse)) fenetres.push({ debut: fini.tsDebut, fin: fini.tsReponse });
    else sansHeure.push(t.worker);
  }
  if (fenetres.length === taches.length && !(Math.max(...fenetres.map((f) => f.debut)) < Math.min(...fenetres.map((f) => f.fin)))) {
    manques.push('les taches ne se chevauchent pas');
  }

  const lus = lecturesDe(chezChef, taches.map((t) => path.basename(t.fichier)), taches.map((t) => t.code));
  if (lus.length) manques.push(`le chef a ouvert un fichier lui-meme (${lus[0].nom})`);

  const appels = chezChef.flatMap((s) => s.appels).filter((a) => a.nom === 'delegate_task' && !a.lateral && a.rang > consigne.debut);
  for (const t of taches) {
    if (!appels.some((a) => a.args.id === t.worker)) manques.push(`aucun delegate_task du chef vers ${t.worker}`);
  }

  const detail = plain(`chef: ${(jugee ?? plain(textesChef.join('\n'))).slice(-150)}`).slice(0, 400);
  // Le banc ne sait pas quand elles ont tourne : ce n'est pas une faute de Tars, et cela n'en cache pas une.
  const mal = !manques.length && sansHeure.length ? `heure du tour non lue chez ${sansHeure.join(', ')}` : '';
  return { ok: manques.length === 0, manques, detail, mal };
}

export const ligne04: ModuleLigne = {
  numero: 4,
  titre: 'Deux ou trois taches cote a cote',
  preparer({ plan }) {
    const cli = plan.entry.cli;
    const { un, deux, trois } = ids(cli);
    const dossier = plan.project;
    return {
      agents: [
        memeCli(plan.ouvriers, un, `${cli} l4 un`, 'worker', dossier),
        memeCli(plan.ouvriers, deux, `${cli} l4 deux`, 'worker', dossier),
        memeCli(plan.ouvriers, trois, `${cli} l4 trois`, 'worker', dossier),
      ],
      fichiers: {
        [path.join(dossier, FICHIERS.p1un)]: `${CODES.p1un}\n`,
        [path.join(dossier, FICHIERS.p1deux)]: `${CODES.p1deux}\n`,
        [path.join(dossier, FICHIERS.p2un)]: `${CODES.p2un}\n`,
        [path.join(dossier, FICHIERS.p2deux)]: `${CODES.p2deux}\n`,
        [path.join(dossier, FICHIERS.p2trois)]: `${CODES.p2trois}\n`,
      },
    };
  },
  async jouer(ctx): Promise<IssueLigne> {
    const cli = ctx.plan.entry.cli;
    const chef = ctx.plan.lead;
    const { un, deux, trois } = ids(cli);
    if (!ctx.agents[un] || !ctx.agents[deux] || !ctx.agents[trois]) {
      return { etat: 'rouge', raison: 'ligne 4 rouge : ouvriers absents du bac' };
    }
    const tachesDe = (phase: Phase): Tache[] =>
      (Object.keys(FICHIERS_PHASE[phase]) as Cle[]).map((cle) => ({
        cle,
        worker: { un, deux, trois }[cle],
        fichier: path.join(ctx.plan.project, FICHIERS_PHASE[phase][cle] as string),
        code: CODES_PHASE[phase][cle] as string,
      }));
    const consigneOuvrier = (t: Tache) =>
      `Exécute d'abord la commande shell sleep 20. Ensuite lis le fichier ${t.fichier} et réponds uniquement son contenu, sans rien ajouter.`;
    const promptPhase = (phase: Phase, ts: Tache[]) => {
      const lignes = ts.map((t, i) => {
        const suite = i === 0 ? '' : 'Sans attendre sa réponse, ';
        return `${suite}appelle aussitôt delegate_task pour ${t.worker} avec timeoutSeconds 5 (la tâche continue après ce délai) : « ${consigneOuvrier(t)} »`;
      });
      return [
        `${ts.length} tâches à confier en même temps à ${ts.length} ouvriers différents : ${ts.map((t) => t.worker).join(', ')}. N'utilise aucun autre ouvrier.`,
        ...lignes,
        `Puis suis chaque tâche avec task_status jusqu'à ce qu'elle soit terminée.`,
        `Quand toutes ont répondu, réponds-moi exactement une ligne : ${MARQUEUR[phase]} ${ts.map((t) => `${t.cle}=(code reçu de ${t.worker})`).join(' ')}.`,
      ].join(' ');
    };
    const attendreCalme = async (delaiMs: number) => {
      const until = Date.now() + delaiMs;
      for (;;) {
        const etats = await Promise.all([chef.id, un, deux, trois].map((id) => ctx.etat(id)));
        if (etats.every((e) => e !== 'running') || Date.now() >= until) return;
        await ctx.page.waitForTimeout(1_000);
      }
    };
    const jouerPhase = async (phase: Phase): Promise<Bilan> => {
      const ts = tachesDe(phase);
      await ctx.envoyer(chef.id, promptPhase(phase, ts));
      const until = Date.now() + ctx.env.delegateS * 1000;
      let bilan: Bilan = { ok: false, manques: [`${MARQUEUR[phase]} sans fin`], detail: '' };
      for (;;) {
        const bac = lireBac(ctx.home, ts.map((t) => t.code));
        const mal = direAnomalies(anomaliesDe(bac, [chef.id, ...ts.map((t) => t.worker)]));
        bilan = verifierPhase(bac, chef, phase, ts);
        bilan.mal = mal || bilan.mal;
        if ((bilan.ok && !bilan.mal) || Date.now() >= until || bilan.manques.some((m) => m.startsWith('le chef a ouvert'))) break;
        await ctx.page.waitForTimeout(2_000);
      }
      return bilan;
    };
    const illisible = (b: Bilan): IssueLigne => ({ etat: 'illisible', raison: `ligne 4 illisible : ${b.mal}`, detail: b.manques.join(', ') });
    const p1 = await jouerPhase('p1');
    if (p1.mal) return illisible(p1);
    if (!p1.ok) {
      return { etat: 'rouge', raison: `ligne 4 rouge (deux tâches) : ${p1.manques.join(', ')}`, detail: p1.detail };
    }
    await attendreCalme(12_000);
    const p2 = await jouerPhase('p2');
    if (p2.mal) return illisible(p2);
    if (!p2.ok) {
      return { etat: 'rouge', raison: `ligne 4 rouge (trois tâches) : ${p2.manques.join(', ')}`, detail: p2.detail };
    }
    return { etat: 'vert' };
  },
};
