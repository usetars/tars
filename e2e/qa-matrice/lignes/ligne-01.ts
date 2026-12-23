/**
 * Ligne 1 : chaque chef avec chaque ouvrier. Le chef delegue a l'ouvrier, qui repond et renvoie un message.
 *
 * Les couples (`plan.couples`) : cette CLI avec elle-meme, puis avec chaque autre, comme chef et comme ouvrier. La ligne
 * est verte si tous sont verts. Un couple injouable sur cette machine (binaire, connexion) reste « pas joue » avec sa
 * raison, et la ligne avec lui. Un couple que la matrice ecarte (une CLI dont le banc ne lit pas les sessions, un defaut
 * connu) est nomme dans le tableau des couples sans peser sur la ligne : il n'y est pas jouable. Un defaut connu se joue
 * une fois, chez la CLI qui l'a, avec elle-meme : il y sort rouge sous son nom, et ne compte que dans le role qui l'a.
 *
 * Quatre cellules par couple, lues dans les sessions des deux agents (../sessions.ts), jamais sur leurs ecrans :
 * - delegate.reaches : la session de l'ouvrier porte la tache, au nom du chef ;
 * - delegate.answer : le resultat de `delegate_task` ou de `task_status`, chez le chef, finit par la reponse finale que
 *   l'ouvrier a ecrite, et elle porte le mot. Un retour fini qui rend autre chose est rouge, meme suivi du bon ;
 * - turn : Tars a vu l'ouvrier au travail, puis au repos ;
 * - reply : la session du chef porte le message de l'ouvrier.
 *
 * Une session du couple que le banc n'a pas su lire rend le couple « illisible », vert ou rouge par ailleurs.
 */
import { plain } from '../matrix-live';
import type { AgentSpec, Couple, CoupleState } from '../matrix-live';
import { anomaliesDe, contientDansLOrdre, direAnomalies, enveloppe, lireBac, reponseRendue, retoursDe, retoursFaux, toursDe } from '../sessions';
import type { Anomalie, Bac } from '../sessions';
import type { CellCheck, IssueRole, LigneContexte, ModuleLigne } from './contrat';

export type Tour1 = { before: string; seen: ReadonlySet<string>; after: string };

/** Les quatre cellules d'un couple, d'apres le bac. */
export function jugerCouple({ par: sessions }: Bac, chef: AgentSpec, ouvrier: AgentSpec, R: string, D: string, tour: Tour1): CellCheck[] {
  const chezChef = sessions.get(chef.id) ?? [];
  const chezOuvrier = sessions.get(ouvrier.id) ?? [];
  const sans = (qui: string, s: unknown[]) => (s.length ? '' : ` ; aucune session de ${qui} dans agents.json`);
  const fin = (s: string) => plain(s).slice(-180);
  const recus = toursDe(chezOuvrier, [enveloppe(chef.name, chef.id), R]);
  const reponse = recus.map((t) => t.reponse).filter(Boolean).pop() ?? '';
  const consigne = toursDe(chezChef, [ouvrier.id, R])[0];
  const retours = consigne ? retoursDe(chezChef, ouvrier.id, consigne.debut) : [];
  const faux = retoursFaux(retours, chezOuvrier);
  // Lu a l'ecran de l'ouvrier : le mot n'est pas revenu par Tars.
  const ecran = chezChef.some((s) => s.appels.some((a) => a.nom === 'get_agent_output')) ? ' ; le chef a appele get_agent_output' : '';
  const revenue = reponse.includes(D) && !faux.length && retours.some((r) => reponseRendue(r.texte, reponse));
  const reply = chezChef.some((s) => s.textes.some((t) => t.qui === 'utilisateur' && contientDansLOrdre(t.texte, [enveloppe(ouvrier.name, ouvrier.id), R])));
  const couple = `${chef.name} -> ${ouvrier.name}`;
  return [
    { couple, name: 'delegate.reaches', green: recus.length > 0, detail: `${recus.length} tour(s) ouvert(s) par le chef chez l ouvrier${sans('l ouvrier', chezOuvrier)}` },
    {
      couple, name: 'delegate.answer', green: revenue,
      detail: `${faux.length ? `Tars a rendu autre chose que la reponse de l ouvrier: ${fin(faux[0].texte) || '(rien)'} ; ` : ''}reponse de l ouvrier: ${fin(reponse) || '(aucune)'} ; rendu au chef: ${retours.map((r) => fin(r.texte)).join(' / ') || '(rien)'}${ecran}${sans('chef', chezChef)}`,
    },
    {
      couple, name: 'turn', green: tour.before !== 'running' && tour.seen.has('running') && tour.after !== 'running',
      detail: `avant ${tour.before}, vu ${[...tour.seen].filter(Boolean).join('/')}, apres ${tour.after}`,
    },
    { couple, name: 'reply', green: reply, detail: `message de l ouvrier ${reply ? 'dans' : 'absent de'} la session du chef${sans('chef', chezChef)}` },
  ];
}

async function jouerCouple(ctx: LigneContexte, chef: AgentSpec, ouvrier: AgentSpec): Promise<{ cells: CellCheck[]; mal: Anomalie[] }> {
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
    const bac = lireBac(ctx.home, [R, D]);
    const cells = jugerCouple(bac, chef, ouvrier, R, D, { before, seen, after });
    const mal = anomaliesDe(bac, [chef.id, ouvrier.id]);
    if ((cells.every((c) => c.green) && !mal.length) || Date.now() >= until) return { cells, mal };
    await ctx.page.waitForTimeout(2_000);
  }
}

type Issue = CoupleState & { cellules: CellCheck[]; detail: string; compte: boolean; defaut: boolean };

/** Ce qu'une reponse que Tars ne lit pas rend rouge ; une autre cellule rouge n'est pas ce defaut. */
const CELLULES_DU_DEFAUT = ['delegate.answer', 'turn'];

const nomDe = (c: { chef: string; ouvrier: string }) => `${c.chef} -> ${c.ouvrier}`;

async function jouerUn(ctx: LigneContexte, c: Couple): Promise<Issue> {
  const clis = { chef: c.cliChef, ouvrier: c.cliOuvrier };
  const issue = (etat: Issue['etat'], raison: string, detail = '', cellules: CellCheck[] = []): Issue =>
    ({ ...clis, etat, raison, detail, cellules, compte: !c.ecarte, defaut: !!c.defaut });
  if (c.raison) return issue('pas joue', c.raison);
  const aDemarrer = [c.chef, c.ouvrier].filter((a) => a.differe).map((a) => a.id);
  try {
    const absents = Object.entries(aDemarrer.length ? await ctx.demarrer(aDemarrer) : {});
    if (absents.length) return issue('rouge', 'CLI non demarree', absents.map(([id, pourquoi]) => `${id} : ${pourquoi}`).join(' ; '));
    const { cells, mal } = await jouerCouple(ctx, c.chef, c.ouvrier);
    const reds = cells.filter((x) => !x.green);
    if (mal.length) return issue('illisible', direAnomalies(mal), reds.map((x) => `${x.name}: ${x.detail}`).join(' | '), cells);
    const noms = reds.map((x) => x.name);
    const connu = c.defaut && noms.includes('delegate.answer') && noms.every((n) => CELLULES_DU_DEFAUT.includes(n)) ? `${c.defaut} : ` : '';
    return issue(reds.length ? 'rouge' : 'vert', `${connu}${noms.join(', ')}`, reds.map((x) => `${x.name}: ${x.detail}`).join(' | '), cells);
  } finally {
    if (aDemarrer.length) await ctx.arreter(aDemarrer);
  }
}

/** L'issue d'un ensemble de couples : un rouge l'emporte, puis une session illisible, puis un couple attendu et non joue. */
function verdict(issues: Issue[]): IssueRole {
  const dire = (xs: Issue[]) => xs.map((x) => `${nomDe(x)} (${x.raison})`).join(' ; ');
  const rouges = issues.filter((x) => x.etat === 'rouge');
  if (rouges.length) return { etat: 'rouge', raison: `ligne 1 rouge : ${dire(rouges)}`, detail: rouges.map((x) => `${nomDe(x)} : ${x.detail}`).join(' | ') };
  const illisibles = issues.filter((x) => x.etat === 'illisible');
  if (illisibles.length) return { etat: 'illisible', raison: `ligne 1 illisible : ${dire(illisibles)}`, detail: illisibles.map((x) => x.detail).join(' | ') };
  const manquants = issues.filter((x) => x.compte && x.etat === 'pas joue');
  if (manquants.length) return { etat: 'pas joue', raison: `couple non joue : ${dire(manquants)}` };
  // Verte pour les couples joues, et elle dit de qui elle ne parle pas.
  const joues = new Set(issues.filter((x) => x.etat === 'vert').flatMap((x) => [x.chef, x.ouvrier]));
  const ecartes = issues.filter((x) => !x.compte);
  if (!joues.size) return { etat: 'pas joue', raison: `aucun couple joue : ${dire(ecartes)}` };
  const sans = [...new Set(ecartes.map((x) => (joues.has(x.chef) && !joues.has(x.ouvrier) ? x.ouvrier : joues.has(x.ouvrier) && !joues.has(x.chef) ? x.chef : nomDe(x))))];
  return { etat: 'vert', ...(sans.length ? { raison: `non joue avec : ${sans.join(', ')}` } : {}) };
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
      roles: { lead: verdict(issues.filter((x) => x.chef === cli && !x.defaut)), worker: verdict(issues.filter((x) => x.ouvrier === cli)) },
      cellules: issues.flatMap((x) => x.cellules),
      couples: issues.map(({ chef, ouvrier, etat, raison }) => ({ chef, ouvrier, etat, raison })),
    };
  },
};
