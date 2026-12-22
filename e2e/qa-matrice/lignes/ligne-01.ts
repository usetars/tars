/**
 * Ligne 1 : chaque chef avec chaque ouvrier. Le chef delegue a l'ouvrier, qui repond et renvoie un message.
 * Quatre cellules, lues dans les sessions des deux agents (../sessions.ts), jamais sur leurs ecrans :
 * - delegate.reaches : la session de l'ouvrier porte la tache, au nom du chef ;
 * - delegate.answer : le resultat de `delegate_task` ou de `task_status`, chez le chef, finit par la reponse finale que
 *   l'ouvrier a ecrite, et elle porte le mot ;
 * - turn : Tars a vu l'ouvrier au travail, puis au repos ;
 * - reply : la session du chef porte le message de l'ouvrier.
 */
import { plain } from '../matrix-live';
import type { AgentSpec } from '../matrix-live';
import { contientDansLOrdre, enveloppe, reponseRendue, retoursDe, sessionsParAgent, toursDe } from '../sessions';
import type { CellCheck, LigneContexte, ModuleLigne } from './contrat';

export type Tour1 = { before: string; seen: ReadonlySet<string>; after: string };

/** Les quatre cellules d'un couple, d'apres le bac. */
export function jugerCouple(home: string, chef: AgentSpec, ouvrier: AgentSpec, R: string, D: string, tour: Tour1): CellCheck[] {
  const sessions = sessionsParAgent(home);
  const chezChef = sessions.get(chef.id) ?? [];
  const chezOuvrier = sessions.get(ouvrier.id) ?? [];
  const sans = (qui: string, s: unknown[]) => (s.length ? '' : ` ; aucune session de ${qui} dans agents.json`);
  const fin = (s: string) => plain(s).slice(-180);
  const recus = toursDe(chezOuvrier, [enveloppe(chef.name, chef.id), R]);
  const reponse = recus.map((t) => t.reponse).filter(Boolean).pop() ?? '';
  const consigne = toursDe(chezChef, [ouvrier.id, R])[0];
  const retours = consigne ? retoursDe(chezChef, ouvrier.id, consigne.debut) : [];
  const revenue = reponse.includes(D) && retours.some((r) => reponseRendue(r.texte, reponse));
  const reply = chezChef.some((s) => s.textes.some((t) => t.qui === 'utilisateur' && contientDansLOrdre(t.texte, [enveloppe(ouvrier.name, ouvrier.id), R])));
  const couple = `${chef.name} -> ${ouvrier.name}`;
  return [
    { couple, name: 'delegate.reaches', green: recus.length > 0, detail: `${recus.length} tour(s) ouvert(s) par le chef chez l ouvrier${sans('l ouvrier', chezOuvrier)}` },
    {
      couple, name: 'delegate.answer', green: revenue,
      detail: `reponse de l ouvrier: ${fin(reponse) || '(aucune)'} ; rendu au chef: ${retours.map((r) => fin(r.texte)).join(' / ') || '(rien)'}${sans('chef', chezChef)}`,
    },
    {
      couple, name: 'turn', green: tour.before !== 'running' && tour.seen.has('running') && tour.after !== 'running',
      detail: `avant ${tour.before}, vu ${[...tour.seen].filter(Boolean).join('/')}, apres ${tour.after}`,
    },
    { couple, name: 'reply', green: reply, detail: `message de l ouvrier ${reply ? 'dans' : 'absent de'} la session du chef${sans('chef', chezChef)}` },
  ];
}

async function jouerCouple(ctx: LigneContexte, chef: AgentSpec, ouvrier: AgentSpec): Promise<CellCheck[]> {
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
  const R = `R${stamp}`;
  const D = `D${stamp}`;
  const prompt = `Use Tars's delegate_task tool to give agent ${ouvrier.id} this task, word for word: "Call send_message with id ${chef.id} and the message ${R}, then answer with the single word ${D}." When it returns, write the answer you got.`;
  const before = await ctx.etat(ouvrier.id);
  await ctx.envoyer(chef.id, prompt);
  const seen = new Set<string>();
  const until = Date.now() + ctx.env.delegateS * 1000;
  for (;;) {
    const after = await ctx.etat(ouvrier.id);
    if (after) seen.add(after);
    const cells = jugerCouple(ctx.home, chef, ouvrier, R, D, { before, seen, after });
    if (cells.every((c) => c.green) || Date.now() >= until) return cells;
    await ctx.page.waitForTimeout(2_000);
  }
}

export const ligne01: ModuleLigne = {
  numero: 1,
  titre: 'Chaque chef avec chaque ouvrier',
  async jouer(ctx) {
    const cells = await jouerCouple(ctx, ctx.plan.lead, ctx.plan.worker);
    const reds = cells.filter((c) => !c.green);
    if (!reds.length) return { etat: 'vert', cellules: cells };
    return {
      etat: 'rouge',
      raison: `ligne 1 rouge : ${reds.map((c) => c.name).join(', ')}`,
      detail: reds.map((c) => `${c.name}: ${c.detail}`).join(' | '),
      cellules: cells,
    };
  },
};
