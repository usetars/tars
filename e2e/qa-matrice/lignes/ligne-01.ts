/**
 * Ligne 1 : chaque chef avec chaque ouvrier. Le chef delegue a l'ouvrier, qui repond et renvoie un message.
 * Quatre cellules : delegate.reaches, delegate.answer, turn, reply.
 */
import type { CellCheck } from '../matrix-run';
import type { ModuleLigne } from './contrat';

export const ligne01: ModuleLigne = {
  numero: 1,
  titre: 'Chaque chef avec chaque ouvrier',
  async jouer(ctx) {
    const { plan, env } = ctx;
    const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
    const R = `R${stamp}`;
    const D = `D${stamp}`;
    const prompt = `Use Tars's delegate_task tool to give agent ${plan.worker.id} this task, word for word: "Call send_message with id ${plan.lead.id} and the message ${R}, then answer with the single word ${D}." When it returns, write the answer you got.`;
    const before = await ctx.etat(plan.worker.id);
    await ctx.envoyer(plan.lead.id, prompt);
    const seen = new Set<string>();
    const until = Date.now() + env.delegateS * 1000;
    let cells: CellCheck[] = [];
    for (;;) {
      const after = await ctx.etat(plan.worker.id);
      if (after) seen.add(after);
      cells = ctx.cellules({
        leadScreen: await ctx.ecran(plan.lead.id), workerScreen: await ctx.ecran(plan.worker.id),
        prompt, before, seen, after, lead: plan.lead, worker: plan.worker, R, D, transcript: ctx.transcript(),
      });
      if (cells.every((c) => c.green) || Date.now() >= until) break;
      await ctx.page.waitForTimeout(2_000);
    }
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
