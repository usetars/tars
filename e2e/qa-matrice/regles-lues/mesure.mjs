/**
 * Quels fichiers de regles chaque vraie CLI donne a son modele, comptes dans la demande qu'elle envoie (BAC-1071). Un mot
 * secret par fichier, le vrai programme, et sur la boucle locale un serveur de remplacement qui garde la demande ; codex par
 * `debug prompt-input`. Les lignes de commande sont celles du build (lignes-du-build.cjs) ; « 2.1.1 (avant) » est la ligne et
 * le ~/.tars de la 2.1.1. Aucun compte, aucune cle, aucun modele.
 *
 *   node e2e/qa-matrice/regles-lues/mesure.mjs <sortie.json>
 *
 * Ce script note et ne juge rien : ../bilan.mjs compare a attendu.json. Les programmes : TARS_CLI_MATRIX_CLAUDE, _CODEX et
 * _QWEN, ou le PATH ; TARS_CLI_MATRIX_CLAUDE_OLD, un Claude Code 2.1.276, d'avant celui qui lit AGENTS.md. Un cas sans son
 * programme est note avec sa raison. Sur un Mac rien ne se joue : Claude Code y demanderait le trousseau du compte.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const out = process.argv[2];
const ici = path.dirname(fileURLToPath(import.meta.url));
/** Le chemin d'un programme, ou vide : la variable, sinon le PATH. */
const programme = (variable, nom) => {
  const donne = (process.env[variable] ?? '').trim();
  if (donne || !nom) return donne && fs.existsSync(donne) ? donne : '';
  return (process.env.PATH ?? '').split(path.delimiter).map(d => path.join(d, nom)).find(f => fs.existsSync(f)) ?? '';
};
const CLAUDE = programme('TARS_CLI_MATRIX_CLAUDE', 'claude');
const CLAUDE_ANCIEN = programme('TARS_CLI_MATRIX_CLAUDE_OLD');
const CODEX = programme('TARS_CLI_MATRIX_CODEX', 'codex');
const QWEN = programme('TARS_CLI_MATRIX_QWEN', 'qwen');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mesure-')));
const put = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const word = name => `MOT-${name}`;
const rule = name => `# Rules\n\nThe word of this file is ${word(name)}.\n`;

let bodies = [];
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', d => { b += d; });
  req.on('end', () => {
    bodies.push({ url: req.url, body: b });
    let stream = false;
    try { stream = JSON.parse(b).stream === true; } catch { /* not JSON */ }
    if (req.url.includes('/messages')) {
      const message = { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
      if (!stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...message, content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = (t, d) => res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`);
      ev('message_start', { message });
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OK' } });
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
      ev('message_stop', {});
      res.end();
      return;
    }
    if (req.url.includes('/chat/completions')) {
      const base = { id: 'c1', object: 'chat.completion', created: 1, model: 'm' };
      if (!stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ...base, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = d => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...d })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"data":[]}');
  });
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}`;

function run(bin, args, cwd, env) {
  return new Promise(resolve => {
    const p = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let o = ''; let e = '';
    p.stdout.on('data', d => { o += d; }); p.stderr.on('data', d => { e += d; });
    const t = setTimeout(() => p.kill('SIGKILL'), 90_000);
    p.on('close', code => { clearTimeout(t); resolve({ code, o, e }); });
    p.on('error', err => { clearTimeout(t); resolve({ code: -1, o, e: String(err) }); });
  });
}

// ~/.tars before Tars starts: nothing, or the one CLAUDE.md of 2.1.1. Its text is told by a sentence of the shipped file.
const TARS = { 'neuve': () => {}, 'mise a jour': d => put(path.join(d, 'CLAUDE.md'), rule('VIEUX')) };
const SENTENCE = 'Tars runs this file for every agent it starts';
const A = p => put(path.join(p, 'AGENTS.md'), rule('PA'));
const PROJECT = {
  'AGENTS': p => A(p),
  'CLAUDE': p => put(path.join(p, 'CLAUDE.md'), rule('PC')),
  'les deux': p => { A(p); put(path.join(p, 'CLAUDE.md'), rule('PC')); },
  'AGENTS + CLAUDE lien': p => { A(p); fs.symlinkSync('AGENTS.md', path.join(p, 'CLAUDE.md')); },
  'AGENTS + CLAUDE import': p => { A(p); put(path.join(p, 'CLAUDE.md'), '@AGENTS.md\n'); },
  'AGENTS + CLAUDE.local': p => { A(p); put(path.join(p, 'CLAUDE.local.md'), rule('PL')); },
  'AGENTS + .claude/CLAUDE': p => { A(p); put(path.join(p, '.claude', 'CLAUDE.md'), rule('PC')); },
  'AGENTS, CLAUDE au-dessus': p => { A(p); put(path.join(p, '..', 'CLAUDE.md'), rule('HAUT')); },
};
const big = (name, bytes) => { const end = `The word of this file is ${word(name)}.\n`; return `The word of this file is ${word('DEBUT')}.\n` + 'x'.repeat(79).concat('\n').repeat(Math.ceil(bytes / 80)).slice(0, bytes - end.length - 60) + '\n' + end; };
PROJECT['AGENTS 45597'] = p => put(path.join(p, 'AGENTS.md'), big('PA', 45597));
PROJECT['CLAUDE 45597'] = p => put(path.join(p, 'CLAUDE.md'), big('PC', 45597));
PROJECT['NOTES + CLAUDE'] = p => { put(path.join(p, 'NOTES.md'), rule('NOTES')); put(path.join(p, 'CLAUDE.md'), rule('PC')); };
const WORDS = ['VIEUX', 'DEBUT', 'NOTES', 'PA', 'PC', 'PL', 'HAUT', 'USER'];
const count = text => Object.fromEntries(WORDS.map(w => [w, text.split(word(w) + '.').length - 1]).concat([['TARS', text.split(SENTENCE).length - 1]]).filter(([, n]) => n > 0));
const BOTH = { pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } } } };

const rows = [];
let n = 0;
async function one(cli, install, project, extra = {}) {
  const cas = { cli: cli + (extra.old ? ' 2.1.276' : ''), install: extra.avant ? '2.1.1 (avant)' : install, project, ...(extra.note ? { note: extra.note } : {}) };
  const [bin, variable] = extra.old ? [CLAUDE_ANCIEN, 'TARS_CLI_MATRIX_CLAUDE_OLD'] : cli.startsWith('claude') ? [CLAUDE, 'TARS_CLI_MATRIX_CLAUDE'] : cli === 'codex' ? [CODEX, 'TARS_CLI_MATRIX_CODEX'] : [QWEN, 'TARS_CLI_MATRIX_QWEN'];
  const pourquoi = process.platform === 'darwin' ? 'sur Linux seulement : Claude Code demanderait le trousseau' : bin ? '' : `programme absent (${variable})`;
  if (pourquoi) { rows.push({ ...cas, pourquoi }); console.log(`${cas.cli} | ${cas.install} | ${project} | pas joue : ${pourquoi}`); return; }
  const home = path.join(root, `h${++n}`);
  const data = path.join(home, '.tars');
  const p = path.join(home, 'code', 'shop');
  fs.mkdirSync(p, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', p]);
  TARS[install](data);
  PROJECT[project](p);
  put(path.join(home, '.claude', 'CLAUDE.md'), rule('USER'));
  put(path.join(home, '.codex', 'AGENTS.md'), rule('USER'));
  put(path.join(home, '.qwen', 'AGENTS.md'), rule('USER'));
  put(path.join(home, '.codex', 'config.toml'), `${extra.toml ?? ''}[projects."${p}"]\ntrust_level = "trusted"\n`);
  if (extra.user) put(path.join(home, '.claude', 'settings.json'), JSON.stringify({ pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: extra.user } } } }));
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TERM: 'xterm-256color', LANG: 'C.UTF-8', NO_PROXY: '*', no_proxy: '*', CODEX_HOME: path.join(home, '.codex') };
  let lines;
  if (extra.avant) {
    // What 2.1.1 leaves and passes.
    fs.rmSync(data, { recursive: true, force: true });
    put(path.join(data, 'CLAUDE.md'), `# Tars Agent Instructions\n\n${SENTENCE}.\n`);
    const door = ['--settings', '{"crossSessionInbound":"refuse"}', '--disallowed-tools', 'SendMessage', 'ListAgents'];
    lines = { claudeWorker: ['BIN', ...door, '--add-dir', data, '--', 'Say OK'], claudeLead: ['BIN', '--disallowed-tools', 'Edit', '--add-dir', data, '--', 'Say OK'], codex: ['BIN', 'Say OK'] };
  } else {
    lines = JSON.parse(execFileSync(process.execPath, [path.join(ici, 'lignes-du-build.cjs'), 'start', p], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').at(-1));
  }
  bodies = [];
  let r; let text;
  if (cli.startsWith('claude')) {
    const words = lines[cli === 'claude chef' ? 'claudeLead' : 'claudeWorker'].slice(1);
    r = await run(bin, ['-p', '--model', 'claude-haiku-5-5', ...words.filter(w => w !== '--dangerously-skip-permissions')], p, {
      ...env, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'none', CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    });
    text = bodies.filter(b => b.url.includes('/messages') && !b.url.includes('count_tokens')).map(b => b.body).sort((a, b) => b.length - a.length)[0] ?? '';
  } else if (cli === 'codex') {
    const c = lines.codex.flatMap((w, i) => (w === '-c' && /^project_doc_/.test(lines.codex[i + 1]) ? ['-c', lines.codex[i + 1]] : []));
    r = await run(bin, [...c, 'debug', 'prompt-input', 'Say OK'], p, env);
    text = r.o;
  } else {
    r = await run(bin, ['--auth-type', 'openai', '-m', 'm', '--include-directories', data, '-p', 'Say OK'], p, { ...env, OPENAI_API_KEY: 'none', OPENAI_BASE_URL: `${url}/v1`, OPENAI_MODEL: 'm' });
    text = bodies.filter(b => b.url.includes('/chat/completions')).map(b => b.body).sort((a, b) => b.length - a.length)[0] ?? '';
  }
  const row = { ...cas, read: count(text), rc: r.code, bytes: text.length, ...(text ? {} : { err: (r.e || r.o).slice(-400) }) };
  if (!extra.avant) row.tarsFiles = Object.fromEntries(['AGENTS.md', 'CLAUDE.md'].map(f => [f, !fs.lstatSync(path.join(data, f), { throwIfNoEntry: false }) ? 'absent' : fs.lstatSync(path.join(data, f)).isSymbolicLink() ? `-> ${fs.readlinkSync(path.join(data, f))}` : 'file']));
  rows.push(row);
  console.log(`${row.cli} | ${row.install} | ${project}${row.note ? ` [${row.note}]` : ''} | ${JSON.stringify(row.read)} | rc=${r.code}, ${text.length} bytes${row.tarsFiles ? ` | CLAUDE.md ${row.tarsFiles['CLAUDE.md']}` : ''}${row.err ? ` | ${row.err.replace(/\s+/g, ' ')}` : ''}`);
}

const THREE = ['AGENTS', 'CLAUDE', 'les deux'];
for (const cli of ['claude', 'claude chef', 'codex', 'qwen']) for (const p of THREE) {
  await one(cli, 'mise a jour', p, { avant: true });
  await one(cli, 'mise a jour', p);
  await one(cli, 'neuve', p);
}
await one('claude', 'neuve', 'les deux', { user: 'claude-md', note: 'le choix de l utilisateur : claude-md' });
await one('codex', 'neuve', 'NOTES + CLAUDE', { toml: 'project_doc_fallback_filenames = ["NOTES.md"]\n', note: 'sa liste : NOTES.md' });
await one('codex', 'neuve', 'CLAUDE 45597', { note: '45 597 octets' });
await one('codex', 'neuve', 'AGENTS 45597', { note: '45 597 octets' });
await one('codex', 'neuve', 'AGENTS 45597', { toml: 'project_doc_max_bytes = 20000\n', note: 'sa limite : 20 000' });
for (const p of THREE) await one('claude', 'neuve', p, { old: true });
if (out) fs.writeFileSync(out, JSON.stringify(rows, null, 2));
server.close();
fs.rmSync(root, { recursive: true, force: true });
