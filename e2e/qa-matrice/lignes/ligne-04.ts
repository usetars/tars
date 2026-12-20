/**
 * Ligne 4 : deux ou trois taches cote a cote. Le chef du projet principal confie d'abord deux taches a deux
 * ouvriers differents, puis trois taches a trois ouvriers differents, sans attendre la premiere reponse avant de
 * lancer la suivante. Chaque ouvrier ne lit que son fichier et ne repond que son code ; le chef rend chaque code
 * sous le bon libelle. La ligne est verte si les taches se chevauchent, si aucune reponse ne se melange ni ne se
 * perd, et si le chef recoit tous les codes.
 */
import * as fs from 'fs';
import * as path from 'path';
import { plain } from '../matrix-live';
import type { AgentSpec } from '../matrix-live';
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

type Json = Record<string, unknown>;
type Session = { fichier: string; lignes: Json[] };
type Appel = { nom: string; args: string };
type Tache = { cle: Cle; worker: string; fichier: string; code: string };

const texteDe = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((bloc) => {
      if (typeof bloc === 'string') return bloc;
      if (bloc && typeof bloc === 'object' && typeof (bloc as Json).text === 'string') return (bloc as Json).text as string;
      return '';
    })
    .join('\n');
};

const texteAssistant = (j: Json): string => {
  if (j.type === 'response_item') {
    const p = j.payload as Json | undefined;
    if (p?.type === 'message' && p.role === 'assistant') return texteDe(p.content);
    return '';
  }
  if (j.type !== 'assistant') return '';
  const m = j.message as Json | undefined;
  if (!m) return '';
  if (Array.isArray(m.parts)) return texteDe(m.parts);
  return texteDe(m.content);
};

const texteUtilisateur = (j: Json): string => {
  if (j.type === 'response_item') {
    const p = j.payload as Json | undefined;
    if (p?.type === 'message' && p.role === 'user') return texteDe(p.content);
    return '';
  }
  if (j.type !== 'user') return '';
  const m = j.message as Json | undefined;
  if (!m) return '';
  if (Array.isArray(m.parts)) return texteDe(m.parts);
  if (typeof m.content === 'string') return m.content;
  return texteDe(m.content);
};

const appelsDe = (j: Json): Appel[] => {
  const out: Appel[] = [];
  const args = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));
  if (j.type === 'response_item') {
    const p = j.payload as Json | undefined;
    if (typeof p?.type === 'string' && p.type.endsWith('_call')) {
      const ns = typeof p.namespace === 'string' ? `${p.namespace}.` : '';
      const nom = typeof p.name === 'string' ? p.name : p.type;
      out.push({ nom: `${ns}${nom}`, args: args(p.arguments ?? p.input) });
    }
  }
  if (j.type === 'assistant') {
    const m = j.message as Json | undefined;
    if (Array.isArray(m?.parts)) {
      for (const part of m.parts) {
        if (part && typeof part === 'object' && 'functionCall' in part) {
          const fc = (part as Json).functionCall as Json | undefined;
          if (fc) out.push({ nom: typeof fc.name === 'string' ? fc.name : 'functionCall', args: args(fc.args ?? fc.arguments) });
        }
      }
    }
    if (Array.isArray(m?.content)) {
      for (const bloc of m.content) {
        if (bloc && typeof bloc === 'object' && (bloc as Json).type === 'tool_use') {
          const b = bloc as Json;
          out.push({ nom: typeof b.name === 'string' ? b.name : 'tool_use', args: args(b.input) });
        }
      }
    }
  }
  return out;
};

const racinesSessions = (home: string) => [
  path.join(home, '.codex', 'sessions'),
  path.join(home, '.claude', 'projects'),
  path.join(home, '.qwen', 'projects'),
];

const lireSessions = (home: string): Session[] => {
  const out: Session[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith('.jsonl') && fs.statSync(full).size < 4_000_000) {
        const lignes: Json[] = [];
        for (const ligne of fs.readFileSync(full, 'utf8').split('\n')) {
          if (!ligne.trim()) continue;
          try {
            const j: unknown = JSON.parse(ligne);
            if (j && typeof j === 'object' && !Array.isArray(j)) lignes.push(j as Json);
          } catch { /* ligne en cours d'ecriture */ }
        }
        out.push({ fichier: full, lignes });
      }
    }
  };
  racinesSessions(home).forEach(walk);
  return out;
};

const compteLignes = (home: string): Map<string, number> => {
  const m = new Map<string, number>();
  for (const s of lireSessions(home)) m.set(s.fichier, s.lignes.length);
  return m;
};

const tsDe = (j: Json): number => {
  const t = typeof j.timestamp === 'string' ? Date.parse(j.timestamp) : NaN;
  return Number.isFinite(t) ? t : NaN;
};

type Bilan = { ok: boolean; manques: string[]; detail: string };

const verifierPhase = (home: string, avant: Map<string, number>, phase: Phase, taches: Tache[]): Bilan => {
  const marqueur = MARQUEUR[phase];
  const nouvelles: { session: string; j: Json }[] = [];
  for (const session of lireSessions(home)) {
    const debut = avant.get(session.fichier) ?? 0;
    for (const j of session.lignes.slice(debut)) nouvelles.push({ session: session.fichier, j });
  }
  const manques: string[] = [];
  const promptChef = nouvelles.find(({ j }) => texteUtilisateur(j).includes(marqueur));
  if (!promptChef) return { ok: false, manques: [`consigne ${marqueur} absente des sessions`], detail: '' };
  const sessionChef = promptChef.session;
  const idxChef = nouvelles.indexOf(promptChef);

  const textesChef = nouvelles
    .slice(idxChef + 1)
    .filter(({ session, j }) => session === sessionChef && texteAssistant(j))
    .map(({ j }) => texteAssistant(j));
  const reponseChef = plain(textesChef.join('\n'));
  for (const t of taches) {
    if (!reponseChef.includes(t.code)) manques.push(`le chef n'a pas rendu ${t.cle}`);
  }
  const reponseAvecCodes = plain(textesChef.filter((t) => taches.some((x) => t.includes(x.code))).join('\n'));

  const reEtiquette = /(?:^|[^a-zA-Z])(un|deux|trois)\s*[*_`]*\s*[:=]/gi;
  const etiquettes = [...reponseAvecCodes.matchAll(reEtiquette)];
  let etiquetteVue = false;
  for (let i = 0; i < etiquettes.length; i++) {
    const m = etiquettes[i];
    const cle = m[1].toLowerCase() as Cle;
    const t = taches.find((x) => x.cle === cle);
    if (!t) continue;
    etiquetteVue = true;
    const debut = (m.index ?? 0) + m[0].length;
    const fin = i + 1 < etiquettes.length ? (etiquettes[i + 1].index ?? reponseAvecCodes.length) : reponseAvecCodes.length;
    const segment = reponseAvecCodes.slice(debut, fin);
    if (!segment.includes(t.code)) manques.push(`${cle} n'a pas ${t.code}`);
    for (const autre of taches) {
      if (autre.cle !== cle && segment.includes(autre.code)) manques.push(`${cle} porte ${autre.code}`);
    }
  }
  if (!etiquetteVue) {
    for (const t of taches) {
      const occurrences = reponseAvecCodes.split(t.code).length - 1;
      if (occurrences !== 1) manques.push(`code ${t.cle} vu ${occurrences} fois`);
    }
  }

  const fenetres: { cle: Cle; debut: number; fin: number }[] = [];
  for (const t of taches) {
    const entrees = nouvelles.filter(({ session, j }) => session !== sessionChef && texteUtilisateur(j).includes(t.fichier));
    if (!entrees.length) {
      manques.push(`${t.worker} n'a pas recu ${t.fichier}`);
      continue;
    }
    const premiere = entrees[0];
    const sessionOuvrier = premiere.session;
    const idx = nouvelles.indexOf(premiere);
    const apres = nouvelles.slice(idx + 1).filter(({ session }) => session === sessionOuvrier);
    const textes = apres.map(({ j }) => texteAssistant(j)).filter(Boolean).join('\n');
    if (!textes.includes(t.code)) manques.push(`${t.worker} n'a pas repondu ${t.code}`);
    for (const autre of taches) {
      if (autre.cle !== t.cle && textes.includes(autre.code)) manques.push(`${t.worker} a repondu ${autre.code}`);
    }
    const tsDebut = tsDe(premiere.j);
    let tsFin = NaN;
    for (const { j } of apres) {
      if (texteAssistant(j)) {
        const ts = tsDe(j);
        if (Number.isFinite(ts)) tsFin = ts;
      }
    }
    if (!Number.isFinite(tsDebut) || !Number.isFinite(tsFin)) manques.push(`horodatage manquant pour ${t.worker}`);
    else fenetres.push({ cle: t.cle, debut: tsDebut, fin: tsFin });
  }
  if (fenetres.length === taches.length) {
    const debutMax = Math.max(...fenetres.map((f) => f.debut));
    const finMin = Math.min(...fenetres.map((f) => f.fin));
    if (!(debutMax < finMin)) manques.push('les taches ne se chevauchent pas');
  }

  const appelsChef = nouvelles
    .slice(idxChef + 1)
    .filter(({ session }) => session === sessionChef)
    .flatMap(({ j }) => appelsDe(j));
  for (const t of taches) {
    const vu = appelsChef.some((a) => {
      const nom = a.nom.toLowerCase();
      const delegue = nom.includes('delegate_task') || nom.includes('start_agent') || a.args.includes('delegate_task') || a.args.includes('start_agent');
      return delegue && a.args.includes(t.worker) && a.args.includes(t.fichier);
    });
    if (!vu) manques.push(`aucun delegate_task du chef vers ${t.worker}`);
  }

  const detail = plain(`chef: ${(reponseAvecCodes || reponseChef).slice(-150)}`).slice(0, 400);
  return { ok: manques.length === 0, manques, detail };
};

export const ligne04: ModuleLigne = {
  numero: 4,
  titre: 'Deux ou trois taches cote a cote',
  preparer({ plan }) {
    const cli = plan.entry.cli;
    const { un, deux, trois } = ids(cli);
    const dossier = plan.project;
    return {
      agents: [
        memeCli(plan.lead, un, `${cli} l4 un`, 'worker', dossier),
        memeCli(plan.lead, deux, `${cli} l4 deux`, 'worker', dossier),
        memeCli(plan.lead, trois, `${cli} l4 trois`, 'worker', dossier),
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
      const avant = compteLignes(ctx.home);
      await ctx.envoyer(chef.id, promptPhase(phase, ts));
      const until = Date.now() + ctx.env.delegateS * 1000;
      let bilan: Bilan = { ok: false, manques: [`${MARQUEUR[phase]} sans fin`], detail: '' };
      for (;;) {
        bilan = verifierPhase(ctx.home, avant, phase, ts);
        if (bilan.ok || Date.now() >= until) break;
        await ctx.page.waitForTimeout(2_000);
      }
      return bilan;
    };
    const p1 = await jouerPhase('p1');
    if (!p1.ok) {
      return { etat: 'rouge', raison: `ligne 4 rouge (deux tâches) : ${p1.manques.join(', ')}`, detail: p1.detail };
    }
    await attendreCalme(12_000);
    const p2 = await jouerPhase('p2');
    if (!p2.ok) {
      return { etat: 'rouge', raison: `ligne 4 rouge (trois tâches) : ${p2.manques.join(', ')}`, detail: p2.detail };
    }
    return { etat: 'vert' };
  },
};
