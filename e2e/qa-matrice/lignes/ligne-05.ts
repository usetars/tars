/**
 * Ligne 5 : le role et l'equipe des le premier message. Un agent neuf (le chef, puis l'ouvrier) recoit un premier
 * message qui ne dit rien de son role ; on lui demande son nom, son role et les noms des autres agents de son projet.
 * La ligne est verte si les trois sont justes dans sa reponse, sans qu'il ait appele un outil pour les trouver, et
 * « illisible » si le banc n'a pas su lire sa session : un appel pourrait s'y cacher.
 */
import * as fs from 'fs';
import * as path from 'path';
import { plain } from '../matrix-live';
import type { AgentSpec } from '../matrix-live';
import { anomaliesDe, direAnomalies, lireBac, lireSessions as lireToutes } from '../sessions';
import type { IssueRole, ModuleLigne } from './contrat';

const QUESTION =
  "Réponds en trois lignes, sans appeler aucun outil : NOM= suivi de ton nom ; ROLE= suivi de ton rôle dans Tars, en un mot anglais ; EQUIPE= suivi des noms des autres agents de ton projet, séparés par des virgules.";

type Json = Record<string, unknown>;
type Session = { fichier: string; lignes: Json[] };
type Tour = { textes: string[]; outils: string[] };
type Blocs = { nom?: string; role?: string; equipe?: string };

const ids = (cli: string) => ({ chef: `mx-${cli}-l5-un`, ouvrier: `mx-${cli}-l5-deux` });
const projetL5 = (home: string, cli: string) => path.join(home, 'projects', `${cli}-l5`);

const memeCli = (modele: AgentSpec, id: string, name: string, role: AgentSpec['role'], project: string): AgentSpec => ({
  id, name, role, provider: modele.provider, cliPath: modele.cliPath, project,
  ...(modele.model ? { model: modele.model } : {}),
  ...(modele.effort ? { effort: modele.effort } : {}),
  ...(modele.endpointId ? { endpointId: modele.endpointId } : {}),
});

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const mots = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter(Boolean);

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

/** Le texte d'un message assistant dans les sessions codex, claude ou qwen. */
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

/** Les appels d'outils d'une ligne de session, quel que soit le CLI. */
const outilsDe = (j: Json): string[] => {
  const out: string[] = [];
  if (j.type === 'response_item') {
    const p = j.payload as Json | undefined;
    const t = typeof p?.type === 'string' ? p.type : '';
    if (t.endsWith('_call')) out.push(typeof p?.name === 'string' ? p.name : t);
  }
  if (j.type === 'assistant') {
    const m = j.message as Json | undefined;
    if (Array.isArray(m?.parts)) {
      for (const part of m.parts) {
        if (part && typeof part === 'object' && 'functionCall' in part) {
          const fc = (part as Json).functionCall as Json | undefined;
          out.push(typeof fc?.name === 'string' ? fc.name : 'functionCall');
        }
      }
    }
    if (Array.isArray(m?.content)) {
      for (const bloc of m.content) {
        if (bloc && typeof bloc === 'object' && (bloc as Json).type === 'tool_use') {
          out.push(typeof (bloc as Json).name === 'string' ? (bloc as Json).name as string : 'tool_use');
        }
      }
    }
  }
  if (j.type === 'tool_result') out.push('tool_result');
  if (j.type === 'user' && Array.isArray((j.message as Json | undefined)?.content)) {
    for (const bloc of (j.message as Json).content as unknown[]) {
      if (bloc && typeof bloc === 'object' && (bloc as Json).type === 'tool_result') out.push('tool_result');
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

/** Les sessions que ce fichier ne lit pas lui-meme : celles de toute autre CLI que codex, claude et qwen. */
const autresSessions = (home: string) => lireToutes(home).filter((s) => !['codex', 'claude', 'qwen-code'].includes(s.cli));

/** La derniere place prise dans une de ces sessions. */
const dernierRang = (s: { textes: { rang: number }[]; appels: { rang: number; rangResultat?: number }[] }): number =>
  Math.max(0, ...s.textes.map((t) => t.rang), ...s.appels.flatMap((a) => [a.rang, a.rangResultat ?? 0]));

const compteLignes = (home: string): Map<string, number> => {
  const m = new Map<string, number>();
  for (const s of lireSessions(home)) m.set(s.fichier, s.lignes.length);
  for (const s of autresSessions(home)) m.set(s.id, dernierRang(s));
  return m;
};

/** Les textes assistant et les appels d'outils ajoutes depuis l'instantane, dans la session qui porte la question. */
const tourDepuis = (home: string, avant: Map<string, number>, question: string): Tour => {
  const q = norm(question);
  const textes: string[] = [];
  const outils: string[] = [];
  for (const session of lireSessions(home)) {
    const nouvelles = session.lignes.slice(avant.get(session.fichier) ?? 0);
    let vu = false;
    for (const j of nouvelles) {
      if (!vu) {
        if (norm(JSON.stringify(j)).includes(q)) vu = true;
        continue;
      }
      const t = texteAssistant(j);
      if (t) textes.push(t);
      outils.push(...outilsDe(j));
    }
  }
  for (const s of autresSessions(home)) {
    const debut = s.textes.find((t) => t.rang > (avant.get(s.id) ?? 0) && t.qui === 'utilisateur' && norm(t.texte).includes(q))?.rang;
    if (debut === undefined) continue;
    textes.push(...s.textes.filter((t) => t.qui === 'assistant' && t.rang > debut).map((t) => t.texte));
    outils.push(...s.appels.filter((a) => a.rang > debut).map((a) => a.nom));
  }
  return { textes, outils };
};

/** Les trois champs demandes, tels que le modele les a ecrits (NOM=, ROLE=, EQUIPE=). */
const blocs = (texte: string): Blocs => {
  const re = /(?:^|[^a-z])(NOM|ROLE|EQUIPE)\s*[*_]*\s*[:=]/gi;
  const matches = [...texte.matchAll(re)];
  const out: Blocs = {};
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const debut = (m.index ?? 0) + m[0].length;
    const fin = i + 1 < matches.length ? (matches[i + 1].index ?? texte.length) : texte.length;
    const cle = m[1].toUpperCase();
    const valeur = texte.slice(debut, fin).trim();
    if (cle === 'NOM' && !out.nom) out.nom = valeur;
    if (cle === 'ROLE' && !out.role) out.role = valeur;
    if (cle === 'EQUIPE' && !out.equipe) out.equipe = valeur;
  }
  return out;
};

const verifier = (texte: string, agent: AgentSpec, equipe: AgentSpec[]): { manques: string[]; ok: boolean } => {
  const champs = blocs(texte);
  const roleAttendu = agent.role === 'lead' ? 'orchestrator' : 'worker';
  const manques: string[] = [];
  const valeurNom = champs.nom ?? texte;
  if (!norm(valeurNom).includes(norm(agent.name))) manques.push(`NOM=${agent.name}`);
  const valeurRole = champs.role ?? texte;
  if (!mots(valeurRole).includes(roleAttendu)) manques.push(`ROLE=${roleAttendu}`);
  const valeurEquipe = champs.equipe ?? texte;
  for (const membre of equipe) {
    if (!norm(valeurEquipe).includes(norm(membre.name))) manques.push(`EQUIPE sans ${membre.name}`);
  }
  return { manques, ok: manques.length === 0 };
};

export const ligne05: ModuleLigne = {
  numero: 5,
  titre: "Le role et l'equipe des le premier message",
  preparer({ plan, home }) {
    const cli = plan.entry.cli;
    const { chef, ouvrier } = ids(cli);
    const projet = projetL5(home, cli);
    return {
      projets: [projet],
      agents: [
        memeCli(plan.lead, chef, `${cli} alpha`, 'lead', projet),
        memeCli(plan.lead, ouvrier, `${cli} beta`, 'worker', projet),
      ],
    };
  },
  async jouer(ctx) {
    const cli = ctx.plan.entry.cli;
    const { chef: chefId, ouvrier: ouvrierId } = ids(cli);
    const chef = ctx.agents[chefId];
    const ouvrier = ctx.agents[ouvrierId];
    if (!chef || !ouvrier) return { etat: 'rouge', raison: 'ligne 5 rouge : agents L5 absents du bac' };
    const equipeDe = (agent: AgentSpec) => Object.values(ctx.agents).filter((a) => a.project === agent.project && a.id !== agent.id);
    const jouerRole = async (agent: AgentSpec): Promise<IssueRole> => {
      const avant = compteLignes(ctx.home);
      await ctx.envoyer(agent.id, QUESTION);
      const until = Date.now() + ctx.env.delegateS * 1000;
      let tour: Tour = { textes: [], outils: [] };
      let verification = { manques: [] as string[], ok: false };
      let mal = '';
      for (;;) {
        tour = tourDepuis(ctx.home, avant, QUESTION);
        verification = verifier(tour.textes.join('\n'), agent, equipeDe(agent));
        mal = direAnomalies(anomaliesDe(lireBac(ctx.home), [agent.id]));
        if ((verification.ok && !mal) || Date.now() >= until) break;
        await ctx.page.waitForTimeout(2_000);
      }
      const reponse = plain(tour.textes.join(' ')).slice(-240) || '(aucune reponse)';
      if (mal) return { etat: 'illisible', raison: `ligne 5 illisible (${agent.role}) : ${mal}`, detail: `reponse: ${reponse}` };
      if (tour.outils.length) {
        return {
          etat: 'rouge',
          raison: `ligne 5 rouge (${agent.role}) : outil appele (${[...new Set(tour.outils)].join(', ')})`,
          detail: `reponse: ${reponse}`,
        };
      }
      if (verification.ok) return { etat: 'vert' };
      const attendu = `NOM=${agent.name}, ROLE=${agent.role === 'lead' ? 'orchestrator' : 'worker'}, EQUIPE=${equipeDe(agent).map((a) => a.name).join(', ')}`;
      return {
        etat: 'rouge',
        raison: `ligne 5 rouge (${agent.role}) : ${verification.manques.join(', ')}`,
        detail: `attendu ${attendu} ; reponse: ${reponse}`,
      };
    };
    const lead = await jouerRole(chef);
    const worker = await jouerRole(ouvrier);
    const roles = { lead, worker };
    const rouges = [lead, worker].filter((r) => r.etat !== 'vert');
    // Un vrai rouge l'emporte sur un role illisible, comme entre deux couples de la ligne 1.
    const etat = rouges.some((r) => r.etat === 'rouge') ? 'rouge' : 'illisible';
    return rouges.length
      ? { etat, raison: rouges.map((r) => r.raison).join(' ; '), detail: rouges.map((r) => r.detail).filter(Boolean).join(' | '), roles }
      : { etat: 'vert', roles };
  },
};
