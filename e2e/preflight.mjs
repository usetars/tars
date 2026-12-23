import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

/**
 * What the specs of this run need and do not have, said before the first one
 * starts: a port already taken by another run or another Tars, or an MCP
 * server's bundle that was never built. Each used to show as a page that never
 * came or a tool that never answered, 30 s at a time, with no reason (the
 * owner's list of 21/12, BAC-1063).
 *
 * Both are read from the specs' own text (`apiPort(31605)`, `'mcp-x', 'dist',
 * 'bundle.js'`), so a spec added later is looked at too. Only the specs the
 * command names are, and every one when it names none.
 */

/** A default run leaves these out (playwright.config.ts), or they skip themselves. */
const NOT_BY_DEFAULT = /\.(bench|live)\.spec\.ts$|cli-matrix/;

/** The spec files a `playwright test` command line asks for, as paths from the root. */
export function specsAsked(root, args) {
  const all = fs.readdirSync(path.join(root, 'e2e')).filter(f => f.endsWith('.spec.ts')).sort().map(f => `e2e/${f}`);
  // The command's own word first: `test` is no filter.
  const named = args.slice(1).filter(a => !a.startsWith('-')).map(a => a.replaceAll('\\', '/').replace(/(:\d+){1,2}$/, ''))
    .flatMap(a => all.filter(f => `/${f}`.includes(a) || a.endsWith(`/${f}`)));
  return named.length ? [...new Set(named)] : all.filter(f => !NOT_BY_DEFAULT.test(f));
}

/** Whether something listens on this port of the loopback. */
function taken(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const answer = value => { socket.destroy(); resolve(value); };
    socket.once('connect', () => answer(true));
    socket.once('error', () => answer(false));
    socket.setTimeout(2_000, () => answer(false));
  });
}

const few = names => names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');

/** One line per thing missing, and what to do about it; none when the run can start. */
export async function whatIsMissing({ root, args, offset, lanes = 1, laneStep = 0 }) {
  const ports = new Map();
  const bundles = new Map();
  const note = (map, key, file) => map.set(key, [...new Set([...(map.get(key) ?? []), file])]);
  for (const file of specsAsked(root, args)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const [, call] of text.matchAll(/apiPort\(([^)]*)\)/g)) {
      for (const [base] of call.matchAll(/\b\d{5}\b/g)) {
        // Any lane may play this file (e2e/lanes.mjs).
        for (let lane = 0; lane < lanes; lane++) note(ports, Number(base) + offset - laneStep * lane, file);
      }
    }
    for (const [, server] of text.matchAll(/['"](mcp-[a-z]+)['"],\s*['"]dist['"],\s*['"]bundle\.js['"]/g)) note(bundles, server, file);
  }
  const lines = [];
  for (const [server, files] of bundles) {
    if (fs.existsSync(path.join(root, server, 'dist', 'bundle.js'))) continue;
    lines.push(`${server}/dist/bundle.js is not built, and ${few(files)} start it: (cd ${server} && npm ci && npm run build)`);
  }
  const busy = (await Promise.all([...ports.keys()].map(async port => ((await taken(port)) ? port : null)))).filter(port => port !== null);
  for (const port of busy) {
    lines.push(`port ${port} is already taken, and ${few(ports.get(port))} listen on it: another run or another Tars has it. `
      + `Set E2E_PORT_OFFSET to another number than ${offset}, or wait for it to end`);
  }
  return lines;
}

/** The global setup's first step: throws, and Playwright starts no spec. */
export async function refuseWhatCannotRun({ lanes, laneStep }) {
  const lines = await whatIsMissing({ root: process.cwd(), args: process.argv.slice(2), offset: Number(process.env.E2E_PORT_OFFSET) || 0, lanes, laneStep });
  if (lines.length) throw new Error(`[e2e] this run cannot start:\n${lines.map(line => `  - ${line}`).join('\n')}`);
}
