/**
 * Ligne 9 : les jetons et le cout de chaque tache, un prix inconnu jamais 0.
 * Le chef delegue une tache a l'ouvrier, puis lit son etat avec task_status : sa reponse doit donner
 * les jetons et le cout. Le modele de l'endpoint n'a pas de prix connu : le cout s'affiche unknown, jamais 0.
 */
import { plain } from '../matrix-live';
import type { ModuleLigne } from './contrat';

type Jetons = { input: number; output: number; cacheRead: number; cacheWrite: number };

type TacheVue = {
  id: string;
  agentId: string;
  outcome: string;
  costUSD: number | null;
  tokens: Jetons | null;
  tokensByModel: Record<string, Jetons>;
};

type ApiUsage = {
  electronAPI: { usage: { tasks(q: { sinceDays: number }): Promise<{ tasks: TacheVue[] }> } };
};

type ReponseStatut = { taskId: string; outcome: string; note: string; bloc: string };

const echapper = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const totalJetons = (t: Jetons | null): number =>
  t ? t.input + t.output + t.cacheRead + t.cacheWrite : 0;

/** La reponse de task_status dans les sessions ou a l'ecran : son en-tete, puis la note de jetons et de cout. */
const reponsesStatut = (textes: string[], workerId: string): ReponseStatut[] => {
  const tete = new RegExp(
    `Task ((?:t-[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})) on agent ${echapper(workerId)}: ([a-z_]+)(?: \\([^)]*\\))?\\.`,
    'g',
  );
  const out: ReponseStatut[] = [];
  for (const texte of textes) {
    for (const m of texte.matchAll(tete)) {
      const debut = (m.index ?? 0) + m[0].length;
      const bloc = texte.slice(debut, debut + 300);
      const note = bloc.split(/\n|\\n|"|\}/)[0] ?? '';
      out.push({ taskId: m[1], outcome: m[2], note, bloc });
    }
  }
  return out;
};

export const ligne09: ModuleLigne = {
  numero: 9,
  titre: 'Tokens de chaque tache, prix inconnu jamais 0',
  async jouer(ctx) {
    const { plan, env } = ctx;
    const chef = plan.lead;
    const ouvrier = plan.worker;
    const marque = `D9${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
    const prompt =
      `Use Tars's delegate_task tool to give agent ${ouvrier.id} this task, word for word: ` +
      `"Answer with the single word ${marque}." When it returns, call task_status with the task id it names ` +
      `and read its answer. Then write one line that starts with ETAT9= and copies the first line of the ` +
      `task_status answer, word for word. Finish with FIN9.`;
    await ctx.envoyer(chef.id, prompt);
    const until = Date.now() + env.delegateS * 1000;
    let reponses: ReponseStatut[] = [];
    let ecranChef = '';
    for (;;) {
      ecranChef = await ctx.ecran(chef.id);
      reponses = reponsesStatut([ctx.transcript(), ecranChef, await ctx.ecran(ouvrier.id)], ouvrier.id);
      const finie = reponses.some((r) => !['running', 'queued', 'starting', 'delivered'].includes(r.outcome));
      if (finie || Date.now() >= until) break;
      await ctx.page.waitForTimeout(2_000);
    }
    const statut =
      reponses.find((r) => r.outcome === 'completed' && /tokens?\b|unknown|\$/i.test(r.note)) ??
      reponses.find((r) => r.outcome === 'completed') ??
      reponses[reponses.length - 1];
    if (!statut) {
      return {
        etat: 'rouge',
        raison: 'ligne 9 rouge : aucune reponse de task_status',
        detail: `ecran chef: ${plain(ecranChef).slice(-240)}`,
      };
    }
    if (statut.outcome !== 'completed') {
      return {
        etat: 'rouge',
        raison: `ligne 9 rouge : la tache ${statut.taskId} a fini ${statut.outcome}`,
        detail: `task_status: ${statut.note || statut.bloc.slice(0, 200)}`,
      };
    }

    let tache: TacheVue | undefined;
    const untilRegistre = Date.now() + 15_000;
    for (;;) {
      const rapport = await ctx.page.evaluate(() =>
        (window as unknown as ApiUsage).electronAPI.usage.tasks({ sinceDays: 1 }));
      tache = rapport.tasks.find((t) => t.id === statut.taskId) ??
        rapport.tasks.find((t) => t.agentId === ouvrier.id && t.outcome === 'completed');
      if ((tache && totalJetons(tache.tokens) > 0) || Date.now() >= untilRegistre) break;
      await ctx.page.waitForTimeout(1_000);
    }

    const jetonTexte = /(\d[\d ]*)\s+tokens?\b/i.exec(statut.note);
    const jetonsAffiches = jetonTexte ? Number(jetonTexte[1].replace(/\s/g, '')) : 0;
    const coutInconnu = /\bunknown\b/i.test(statut.note);
    const coutDollar = /\$\s*\d+(?:\.\d+)?/.exec(statut.note)?.[0] ?? '';
    const jetonsRegistre = totalJetons(tache?.tokens ?? null);
    const raisons: string[] = [];
    if (!tache) {
      raisons.push(`tache ${statut.taskId} absente du registre usage.tasks`);
    } else {
      if (jetonsRegistre <= 0) raisons.push('le registre ne compte aucun jeton pour la tache');
      if (jetonsAffiches <= 0) raisons.push("task_status n'affiche pas les jetons");
      else if (jetonsRegistre > 0 && jetonsAffiches !== jetonsRegistre) {
        raisons.push(`task_status affiche ${jetonsAffiches} jetons, le registre ${jetonsRegistre}`);
      }
      if (tache.costUSD !== null) {
        raisons.push(`le registre chiffre ${tache.costUSD} pour un modele sans prix connu (${plan.worker.model ?? 'modele inconnu'})`);
      }
      if (!coutInconnu) raisons.push("task_status n'affiche pas unknown pour le cout");
      if (coutDollar) raisons.push(`task_status affiche un cout en dollars (${coutDollar}) pour un prix inconnu`);
    }
    const detail =
      `task ${statut.taskId}, task_status: "${statut.note}", registre: ${jetonsRegistre} jetons, ` +
      `cout ${tache ? (tache.costUSD === null ? 'null (inconnu)' : String(tache.costUSD)) : 'absent'}, ` +
      `modele ${plan.worker.model ?? 'inconnu'}`;
    if (!raisons.length) return { etat: 'vert', detail };
    return { etat: 'rouge', raison: `ligne 9 rouge : ${raisons.join(', ')}`, detail };
  },
};
