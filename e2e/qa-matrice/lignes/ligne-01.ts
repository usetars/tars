/**
 * Ligne 1 : chaque chef avec chaque ouvrier. Le chef delegue a l'ouvrier, qui repond et renvoie un message.
 *
 * Les couples (`plan.couples`) : cette CLI avec elle-meme, puis avec chaque autre, comme chef et comme ouvrier. La ligne
 * est verte si tous sont verts. Un couple injouable sur cette machine (binaire, connexion) reste « pas joue » avec sa
 * raison, et la ligne avec lui. Une CLI dont le banc ne lit pas les sessions, ou que la matrice ecarte, est nommee dans
 * le tableau des couples sans peser sur la ligne : elle n'y sera jamais jouable.
 *
 * Quatre cellules par couple, lues dans les sessions des deux agents (../sessions.ts), jamais sur leurs ecrans :
 * - delegate.reaches : la session de l'ouvrier porte la tache, au nom du chef ;
 * - delegate.answer : le resultat de `delegate_task` ou de `task_status`, chez le chef, finit par la reponse finale que
 *   l'ouvrier a ecrite, et elle porte le mot ;
 * - turn : Tars a vu l'ouvrier au travail, puis au repos ;
 * - reply : la session du chef porte le message de l'ouvrier.
 */
import { plain } from '../matrix-live';
import type { AgentSpec, Couple, CoupleState } from '../matrix-live';
import { contientDansLOrdre, enveloppe, reponseRendue, retoursDe, sessionsLues, sessionsParAgent, toursDe } from '../sessions';
import type { CellCheck, IssueRole, LigneContexte, ModuleLigne } from './contrat';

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

type Issue = CoupleState & { cellules: CellCheck[]; detail: string; compte: boolean };

const nomDe = (c: { chef: string; ouvrier: string }) => `${c.chef} -> ${c.ouvrier}`;

async function jouerUn(ctx: LigneContexte, c: Couple): Promise<Issue> {
  const noms = { chef: c.cliChef, ouvrier: c.cliOuvrier };
  const issue = (etat: Issue['etat'], raison: string, detail = '', cellules: CellCheck[] = []): Issue =>
    ({ ...noms, etat, raison, detail, cellules, compte: sessionsLues(c.cliChef) && sessionsLues(c.cliOuvrier) });
  if (c.raison) return issue('pas joue', c.raison);
  const aDemarrer = [c.chef, c.ouvrier].filter((a) => a.differe).map((a) => a.id);
  try {
    const absents = Object.entries(aDemarrer.length ? await ctx.demarrer(aDemarrer) : {});
    if (absents.length) return issue('rouge', 'CLI non demarree', absents.map(([id, pourquoi]) => `${id} : ${pourquoi}`).join(' ; '));
    const cells = await jouerCouple(ctx, c.chef, c.ouvrier);
    const reds = cells.filter((x) => !x.green);
    return issue(reds.length ? 'rouge' : 'vert', reds.map((x) => x.name).join(', '), reds.map((x) => `${x.name}: ${x.detail}`).join(' | '), cells);
  } finally {
    if (aDemarrer.length) await ctx.arreter(aDemarrer);
  }
}

/** L'issue d'un ensemble de couples : un rouge l'emporte, puis un couple attendu et non joue. */
function verdict(issues: Issue[]): IssueRole {
  const dire = (xs: Issue[]) => xs.map((x) => `${nomDe(x)} (${x.raison})`).join(' ; ');
  const rouges = issues.filter((x) => x.etat === 'rouge');
  if (rouges.length) return { etat: 'rouge', raison: `ligne 1 rouge : ${dire(rouges)}`, detail: rouges.map((x) => `${nomDe(x)} : ${x.detail}`).join(' | ') };
  const manquants = issues.filter((x) => x.compte && x.etat === 'pas joue');
  if (manquants.length) return { etat: 'pas joue', raison: `couple non joue : ${dire(manquants)}` };
  return { etat: 'vert' };
}

export const ligne01: ModuleLigne = {
  numero: 1,
  titre: 'Chaque chef avec chaque ouvrier',
  preparer({ plan }) {
    const agents = plan.couples.filter((c) => !c.raison).flatMap((c) => [c.chef, c.ouvrier]).filter((a) => a.differe);
    return { agents, projets: [...new Set(agents.map((a) => a.project))] };
  },
  async jouer(ctx) {
    const issues: Issue[] = [];
    for (const c of ctx.plan.couples) issues.push(await jouerUn(ctx, c));
    const cli = ctx.plan.entry.cli;
    return {
      ...verdict(issues),
      roles: { lead: verdict(issues.filter((x) => x.chef === cli)), worker: verdict(issues.filter((x) => x.ouvrier === cli)) },
      cellules: issues.flatMap((x) => x.cellules),
      couples: issues.map(({ chef, ouvrier, etat, raison }) => ({ chef, ouvrier, etat, raison })),
    };
  },
};
