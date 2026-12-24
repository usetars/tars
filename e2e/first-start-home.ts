// The home of a first start of Tars, for the specs that drive it (first-project.spec.ts, setup-assistant.spec.ts): the
// conversations the CLIs left there, as they write them (claude 2.1.345, codex 0.163), and stand-ins of claude, codex and
// gh that record what they are launched with.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { writeNodeCli } from './fixture.mjs';

export const DAY = 86_400_000;
const OURS = '11111111-1111-4111-8111-111111111111';
export const THEIRS = '22222222-2222-4222-8222-222222222222';
export const SHOP_ID = '5b1d2c3e-1111-4aaa-8bbb-111111111111';
export const OTHER_ID = '5b1d2c3e-2222-4aaa-8bbb-222222222222';
export const HOME_ID = '5b1d2c3e-4444-4aaa-8bbb-444444444444';
export const CODEX_ID = '019b1d2c-5555-7aaa-8bbb-555555555555';

/** A signed-in CLI that records its launches (all but its answers about itself) and holds its terminal. */
function recorder(dir: string, name: string, version: string, signedIn = true): string {
  return writeNodeCli(path.join(dir, name), `
const fs = require('fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(version)}); process.exit(0); }
if (args.includes('--help')) { console.log('Usage: ${name} [options]\\n  --resume\\n  --permission-mode <mode>\\n  --model <model>'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') { console.log(JSON.stringify(${JSON.stringify(signedIn ? { loggedIn: true, authMethod: 'claude.ai', email: 'new.user@example.com', orgId: OURS } : { loggedIn: false })})); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(path.join(dir, 'launches.jsonl'))}, JSON.stringify({ cli: ${JSON.stringify(name)}, args, agent: process.env.CLAUDE_AGENT_ID || null }) + '\\n');
setInterval(() => {}, 60000);
`);
}

/**
 * A program on the PATH main asks its programs with, `bin` being the folder of the CLIs the seed's settings name: for the ones
 * main looks for by their command (services/program-sign-ins.ts). It answers its version, and writes down any other question.
 */
export const onPath = (bin: string, name: string, version: string) => recorder(bin, name, version);

const iso = (ago: number) => new Date(Date.now() - ago).toISOString();
const jsonl = (lines: object[]) => lines.map(l => JSON.stringify(l)).join('\n') + '\n';

export function claudeConversation(home: string, folder: string, id: string, { org = OURS, ago = DAY } = {}) {
  const dir = path.join(home, '.claude', 'projects', folder.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), jsonl([
    { type: 'user', sessionId: id, cwd: folder, timestamp: iso(ago + 60_000), uuid: 'u1', message: { role: 'user', content: 'please help' } },
    { type: 'session-owner', accountUuid: 'x', organizationUuid: org, sessionId: id, via: 'oauth' },
    { type: 'assistant', sessionId: id, cwd: folder, timestamp: iso(ago), uuid: 'a1', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }] } },
  ]));
}

export function codexConversation(home: string, folder: string) {
  const at = new Date(Date.now() - 2 * DAY);
  const day = path.join(home, '.codex', 'sessions', String(at.getUTCFullYear()), String(at.getUTCMonth() + 1).padStart(2, '0'), String(at.getUTCDate()).padStart(2, '0'));
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-${at.toISOString().slice(0, 19).replace(/:/g, '-')}-${CODEX_ID}.jsonl`), jsonl([
    { timestamp: at.toISOString(), type: 'session_meta', payload: { id: CODEX_ID, session_id: CODEX_ID, cwd: folder, source: 'cli', timestamp: at.toISOString(), originator: 'codex_cli_rs', cli_version: '0.163.0' } },
    { timestamp: at.toISOString(), type: 'turn_context', payload: { cwd: folder, approval_policy: 'never', model: 'gpt-5.5-codex', turn_id: 't1' } },
    { timestamp: at.toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'speed up the api' }] } },
  ]));
}

/** A home with no project and no agent, both CLIs signed in, and the conversations `fill` writes. */
export function seed(tag: string, fill: (home: string, folder: (name: string) => string) => void, projects: string[] = [], { signedIn = true, agents = [] as object[] } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tars-first-project-${tag}-`)));
  const bin = path.join(home, 'stand-in');
  for (const d of [path.join(home, '.claude'), path.join(home, '.tars'), bin]) fs.mkdirSync(d, { recursive: true });
  const folder = (name: string) => { const p = path.join(home, 'work', name); fs.mkdirSync(p, { recursive: true }); return p; };
  fill(home, folder);
  const claude = recorder(bin, 'claude', '2.1.345 (Claude Code)', signedIn);
  const codex = recorder(bin, 'codex', 'codex-cli 0.163.0');
  // GitHub's own CLI: anything but a question about itself or its sign-in is written down (BAC-1107).
  const gh = recorder(bin, 'gh', 'gh version 2.88.1 (2026-03-12)');
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify(agents));
  fs.writeFileSync(path.join(home, '.tars', 'projects.json'), JSON.stringify(projects.map(folder)));
  fs.writeFileSync(path.join(home, '.tars', 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude, codex, gh },
  }, null, 2));
  return { home, bin, folder };
}

/** `ollama: 'real'`: main asks the address of the settings itself, where the spec serves one. */
export interface Found { paths: Record<string, string>; ollama?: boolean | 'real' }

/**
 * What main's detection finds on this computer, whatever the one that runs the test holds: these programs, and no other. The
 * ones main looks for by their command are not of it: put them on its PATH (onPath).
 */
export const computer = (app: ElectronApplication, found: Found) => app.evaluate(({ ipcMain }, is) => {
  const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
  const kept = globalThis as unknown as { realVersion?: (...a: unknown[]) => unknown };
  kept.realVersion ??= handlers.get('shell:version')!;
  handlers.set('cliPaths:detect', () => is.paths);
  if (is.ollama !== 'real') handlers.set('ollama:test', () => ({ reachable: !!is.ollama }));
  handlers.set('shell:version', (event: unknown, asked: unknown) => {
    const { binary } = asked as { binary: string };
    if (/[\\/]/.test(binary)) return kept.realVersion!(event, asked);
    return { success: false, error: `${binary} is not on this computer` };
  });
}, found);
