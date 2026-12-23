/**
 * Ce qu'un script de pi a demande a Tars. pi peut appeler les outils des serveurs MCP depuis un outil a lui, `codemode` :
 * l'appel est du JavaScript, son resultat est ce que le script a affiche. Le script n'est jamais execute ici : il est lu,
 * et ce qui ne se lit pas a coup sur (un argument calcule, un resultat de trop, une reponse qu'on ne sait plus a qui
 * rendre) rend `undefined`, que le lecteur dit « illisible ».
 *
 * Tests : __tests__/e2e-matrice-sessions.test.ts, S19.
 */
type Json = Record<string, unknown>;
export type AppelScript = { nom: string; args: Json };
export type ResultatScript = { texte: string; echec: boolean };

const objet = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** Une chaine de JavaScript a partir de son guillemet : sa valeur et la place d'apres. Un gabarit a trous n'en est pas une. */
function chaineJs(code: string, debut: number): { valeur: string; fin: number } | undefined {
  const guillemet = code[debut];
  let valeur = '';
  for (let i = debut + 1; i < code.length; i++) {
    const c = code[i];
    if (c === guillemet) return { valeur, fin: i + 1 };
    if (guillemet === '`' ? c === '$' && code[i + 1] === '{' : c === '\n') return undefined;
    if (c !== '\\') { valeur += c; continue; }
    const suite = /^(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/.exec(code.slice(i + 1, i + 12));
    if (suite) { valeur += String.fromCodePoint(parseInt(suite[1] ?? suite[2] ?? suite[3], 16)); i += suite[0].length; continue; }
    const e = code[++i];
    valeur += ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\n': '' } as Record<string, string>)[e] ?? e;
  }
  return undefined;
}

const blancs = (code: string, i: number): number => { while (/\s/.test(code[i] ?? '')) i++; return i; };

/** `{ cle: "texte", autre: 5 }` ecrit en toutes lettres, et rien d'autre. */
function objetJs(code: string, debut: number): { valeur: Json; fin: number } | undefined {
  const valeur: Json = {};
  let i = blancs(code, debut);
  if (code[i] !== '{') return undefined;
  i = blancs(code, i + 1);
  while (code[i] !== '}') {
    const entreGuillemets = /["']/.test(code[i] ?? '') ? chaineJs(code, i) : undefined;
    const cle = entreGuillemets?.valeur ?? /^[A-Za-z_$][\w$]*/.exec(code.slice(i))?.[0];
    if (!cle) return undefined;
    i = blancs(code, entreGuillemets?.fin ?? i + cle.length);
    if (code[i] !== ':') return undefined;
    i = blancs(code, i + 1);
    const texte = /["'`]/.test(code[i] ?? '') ? chaineJs(code, i) : undefined;
    const simple = texte ? undefined : /^(?:true|false|null|-?\d+(?:\.\d+)?)(?![\w$.])/.exec(code.slice(i))?.[0];
    if (!texte && simple === undefined) return undefined;
    valeur[cle] = texte ? texte.valeur : JSON.parse(simple!);
    i = blancs(code, texte ? texte.fin : i + simple!.length);
    if (code[i] === ',') i = blancs(code, i + 1);
    else if (code[i] !== '}') return undefined;
  }
  return { valeur, fin: i + 1 };
}

/** Les appels d'outils du script, dans leur ordre ; aucun quand il ne fait que chercher un outil. */
export function appelsDuScript(code: string): AppelScript[] | undefined {
  const appels: AppelScript[] = [];
  let i = 0;
  while (i < code.length) {
    const reste = code.slice(i);
    const commentaire = /^(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)/.exec(reste);
    if (commentaire) { i += commentaire[0].length; continue; }
    if (/["'`]/.test(code[i])) {
      const s = chaineJs(code, i);
      if (!s) return undefined;
      i = s.fin;
      continue;
    }
    const mot = /^[A-Za-z_$][\w$]*/.exec(reste)?.[0];
    if (!mot) { i++; continue; }
    if (mot !== 'tools') { i += mot.length; continue; }
    const appel = /^tools\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(reste);
    const args = appel && objetJs(code, i + appel[0].length);
    if (!appel || !args || code[blancs(code, args.fin)] !== ')') return undefined;
    appels.push({ nom: appel[1], args: args.valeur });
    i = args.fin;
  }
  return appels;
}

/** Les resultats d'outils que le script a affiches, dans leur ordre : `{ content: [{ text }], isError }`, ou une liste d'eux. */
export function resultatsDuScript(affiche: string[]): ResultatScript[] | undefined {
  const out: ResultatScript[] = [];
  const visiter = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(visiter); return; }
    if (!objet(v)) return;
    if (!Array.isArray(v.content)) { Object.values(v).forEach(visiter); return; }
    const textes = v.content.map((c) => (objet(c) && typeof c.text === 'string' ? c.text : '')).filter(Boolean);
    out.push({ texte: textes.join('\n'), echec: v.isError === true });
  };
  for (const texte of affiche) {
    if (/^Script (?:completed|failed)\n/.test(texte) || !texte.trim()) continue;
    try { visiter(JSON.parse(texte)); } catch { return undefined; }
  }
  return out;
}

/**
 * Chaque appel avec son resultat. Un seul appel, un seul resultat : ils vont ensemble. Plusieurs : dans leur ordre, si le
 * texte de Tars nomme bien l'agent ou la tache de l'appel ; une reponse finie, qui ne nomme personne, ne se rend a aucun.
 */
export function apparier(appels: AppelScript[], resultats: ResultatScript[]): boolean {
  if (appels.length !== resultats.length) return false;
  if (appels.length === 1) return true;
  return appels.every(({ nom, args }, i) => {
    const r = resultats[i];
    if (r.echec) return false;
    if (nom.endsWith('delegate_task')) return / is (?:still running|queued|going into)\b/.test(r.texte) && r.texte.includes(String(args.id));
    if (nom.endsWith('task_status')) return r.texte.includes(String(args.taskId));
    return true;
  });
}
