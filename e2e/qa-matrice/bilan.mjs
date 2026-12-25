/**
 * Le verdict de toute la matrice reelle, sur un ou plusieurs runs : le PC en joue la plupart, un Mac celles dont la connexion
 * n'en sort pas. Prouvee seulement si chaque ligne de chaque CLI est verte quelque part et rouge nulle part, sur une seule
 * version. Une ligne que personne ne joue n'est pas verte, et dit pourquoi.
 *
 * Tests : __tests__/e2e-matrice-bilan.test.ts. Rien n'est lu ni lance ici (../matrix-real.mjs).
 *
 * @typedef {{ cli: string, install: string, project: string, note?: string, read?: Record<string, number>, tarsFiles?: Record<string, string>, rc?: number | null, err?: string, pourquoi?: string }} Lecture
 * @typedef {{ cas: string, etat: string, raison: string }} CasJuge
 * @typedef {{ cli: string, nom?: string, lignes: { ligne: number, etat: string, raison?: string }[], couples?: { chef: string, ouvrier: string, etat: string }[] }} Rapport
 * @typedef {{ nom: string, code: string, rapports: Rapport[], regles?: Lecture[] }} Run : `code`, l'empreinte de ce qu'il a joue
 * @typedef {{ code: string, commit: string, modifiee: boolean }} Version : celle qu'on juge, lue dans le depot ou l'on juge
 * @typedef {{ cli: string, nom: string, ligne: number, titre: string, etat: string, raison: string, run: string }} LigneJugee
 * @typedef {{ prouve: boolean, refus: string, commit: string, lignes: LigneJugee[], regles: CasJuge[] }} Bilan
 */

/** Du plus fort au plus faible : un rouge ne s'efface pas en rejouant. */
const ORDRE = ['rouge', 'illisible', 'vert', 'pas joue'];
const etatConnu = (/** @type {string} */ e) => (ORDRE.includes(e) ? e : 'illisible');
const plusFort = (/** @type {{ etat: string }} */ a, /** @type {{ etat: string }} */ b) => ORDRE.indexOf(a.etat) - ORDRE.indexOf(b.etat);

const casDe = (/** @type {Lecture} */ l) => [l.cli, l.install, l.project, l.note].filter(Boolean).join(' | ');

/**
 * Chaque cas attendu, contre ce que la CLI a vraiment envoye a son modele. Le nombre d'octets ne compte pas.
 * @param {Lecture[]} lus
 * @param {Lecture[]} attendus
 * @returns {CasJuge[]}
 */
export function jugerRegles(lus, attendus) {
  const juges = attendus.map((attendu) => {
    const cas = casDe(attendu);
    const lu = lus.find((l) => casDe(l) === cas);
    if (!lu) return { cas, etat: 'pas joue', raison: 'cas absent de la mesure' };
    if (lu.pourquoi) return { cas, etat: 'pas joue', raison: lu.pourquoi };
    if (lu.rc !== 0 || !lu.read) return { cas, etat: 'illisible', raison: `la CLI a rendu ${lu.rc}${lu.err ? ` (${lu.err.replace(/\s+/g, ' ').slice(-200)})` : ''}` };
    const { read } = lu;
    const ecarts = [...new Set([...Object.keys(attendu.read ?? {}), ...Object.keys(read)])]
      .filter((mot) => (read[mot] ?? 0) !== (attendu.read?.[mot] ?? 0))
      .map((mot) => `${mot} lu ${read[mot] ?? 0} fois au lieu de ${attendu.read?.[mot] ?? 0}`);
    for (const [fichier, etat] of Object.entries(attendu.tarsFiles ?? {})) {
      if (lu.tarsFiles?.[fichier] !== etat) ecarts.push(`~/.tars/${fichier} : ${lu.tarsFiles?.[fichier] ?? 'non note'} au lieu de ${etat}`);
    }
    return { cas, etat: ecarts.length ? 'rouge' : 'vert', raison: ecarts.join(', ') };
  });
  const connus = new Set(attendus.map(casDe));
  return [...juges, ...lus.filter((l) => !connus.has(casDe(l))).map((l) => ({ cas: casDe(l), etat: 'illisible', raison: 'cas que rien n\'attendait' }))];
}

/** Pourquoi ces runs ne se jugent pas ensemble, ou vide. */
const refusDe = (/** @type {Run[]} */ runs, /** @type {Version} */ version) => {
  if (!runs.length) return 'aucun run';
  if (!version.commit || version.modifiee) return `la version jugée n'est pas un commit${version.modifiee ? ' (fichiers modifiés)' : ''}`;
  const autres = runs.filter((r) => !r.code || r.code !== version.code);
  return autres.length ? `run d'une autre version : ${autres.map((r) => r.nom).join(', ')}` : '';
};

/**
 * @param {{ matrice: { lignes: { ligne: number, titre: string }[], clis: { cli: string, nom: string }[] }, attendus: Lecture[], version: Version, runs: Run[] }} entree
 * @returns {Bilan}
 */
export function bilanDe({ matrice, attendus, version, runs }) {
  // La ligne 1 est verte pour les couples qu'un run a joues : un couple ecarte partout n'est prouve par personne.
  const nomDe = (/** @type {{ chef: string, ouvrier: string }} */ c) => `${c.chef} -> ${c.ouvrier}`;
  const joues = new Set(runs.flatMap((r) => r.rapports).flatMap((x) => x.couples ?? []).filter((c) => c.etat === 'vert').map(nomDe));
  const jamaisJoues = (/** @type {string} */ cli) => matrice.clis.flatMap((y) => (y.cli === cli ? [{ chef: cli, ouvrier: cli }] : [{ chef: cli, ouvrier: y.cli }, { chef: y.cli, ouvrier: cli }]))
    .map(nomDe).filter((c) => !joues.has(c));
  const lignes = matrice.clis.flatMap(({ cli, nom }) => matrice.lignes.map(({ ligne, titre }) => {
    const vues = runs.flatMap((r) => r.rapports.filter((x) => x.cli === cli).flatMap((x) => x.lignes.filter((l) => l.ligne === ligne)
      .map((l) => ({ nom: x.nom ?? nom, etat: etatConnu(l.etat), raison: l.raison ?? '', run: r.nom }))));
    const [vue] = vues.sort(plusFort);
    const manquent = ligne === 1 && vue?.etat === 'vert' ? jamaisJoues(cli) : [];
    if (manquent.length) return { cli, ligne, titre, ...vue, etat: 'pas joue', raison: `couple jamais joue : ${manquent.join(', ')}` };
    return { cli, ligne, titre, ...(vue ?? { nom, etat: 'pas joue', raison: 'aucun run ne la joue', run: '' }) };
  }));
  const mesures = runs.filter((r) => r.regles).map((r) => jugerRegles(r.regles ?? [], attendus));
  const cas = [...new Set((mesures.length ? mesures : [jugerRegles([], attendus)]).flat().map((c) => c.cas))];
  const regles = cas.map((c) => (mesures.length ? mesures : [jugerRegles([], attendus)]).flat().filter((x) => x.cas === c).sort(plusFort)[0]);
  const refus = refusDe(runs, version);
  return { prouve: !refus && [...lignes, ...regles].every((x) => x.etat === 'vert'), refus, commit: version.commit, lignes, regles };
}

const plages = (/** @type {number[]} */ ns) => ns.join(', ');

/** Le verdict en clair : la premiere ligne le dit tout entier.
 * @param {Bilan} b */
export function direBilan(b) {
  const manque = b.lignes.filter((l) => l.etat !== 'vert');
  const regles = b.regles.filter((c) => c.etat !== 'vert');
  const out = [b.refus ? `REFUSÉ : ${b.refus}` : b.prouve ? `MATRICE PROUVÉE, ${b.lignes.length} lignes et ${b.regles.length} lectures des règles`
    : `PAS PROUVÉ : ${manque.length} ligne(s) sur ${b.lignes.length}, et ${regles.length} lecture(s) des règles sur ${b.regles.length}`];
  if (b.commit) out.push(`version : ${b.commit}`);
  for (const cli of [...new Set(b.lignes.map((l) => l.cli))]) {
    const siennes = b.lignes.filter((l) => l.cli === cli);
    const vertes = siennes.filter((l) => l.etat === 'vert');
    const [premiere] = vertes.length ? vertes : siennes;
    out.push(`${premiere.nom} : ${vertes.length} prouvée(s) sur ${siennes.length}${vertes.length ? ` (${plages(vertes.map((l) => l.ligne))} ; ${[...new Set(vertes.map((l) => l.run))].join(', ')})` : ''}`);
    const groupes = new Map();
    for (const l of siennes.filter((x) => x.etat !== 'vert')) groupes.set(`${l.etat} : ${l.raison || 'sans raison'}`, [...(groupes.get(`${l.etat} : ${l.raison || 'sans raison'}`) ?? []), l.ligne]);
    for (const [quoi, ns] of groupes) out.push(`  ligne ${plages(ns)}, ${quoi}`);
  }
  if (regles.length) out.push('Les règles lues par chaque CLI :', ...regles.map((c) => `  ${c.cas}, ${c.etat} : ${c.raison}`));
  return `${out.join('\n')}\n`;
}
