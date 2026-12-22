import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * What a Claude Code agent is told at its start reaches it whole (BAC-1048). Claude Code gives the model a hook's
 * additionalContext up to 10,000 characters; past it, the first 2,000 and the name of a file.
 *
 * The real app, its real local API, and Tars's own SessionStart hook as Claude Code runs it, both of them (the .sh of
 * macOS and Linux, the Node one of Windows), each with the agent's own token, on a project with 1,100 memory notes and
 * 24 teammates. No CLI is started.
 *
 * The ways it fails, written before the fix:
 * 1. The text the hook hands Claude Code is over 10,000 characters, for a worker or an orchestrator.
 * 2. In it, the role, the rules or "How Tars works" are missing, or come after the team.
 * 3. What is left out is not said: how many notes, in which folder.
 * 4. The two hooks say different things.
 * The artefact: values.json (each text's length and the order of its sections), app.log.
 *   npx playwright test e2e/start-text-within-the-hook.spec.ts
 */

const CAP = 10_000;
const NOTES = 1100;

test("a claude agent's start text holds in what claude code lets a hook say, its role and rules before its team", async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-start-text-'));
  const project = path.join(home, 'projects', 'probe');
  const dir = path.join(home, '.tars');
  const memory = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  for (const d of [project, dir, memory]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(memory, 'MEMORY.md'), '# Index\n'.padEnd(20_000, 'i'));
  for (let i = 0; i < NOTES; i++) fs.writeFileSync(path.join(memory, `note_${String(i).padStart(4, '0')}.md`), `NOTE-${i} `.padEnd(2500, 'x'));
  const at = { createdAt: '2026-12-20T08:00:00.000Z', lastActivity: '2026-12-20T08:00:00.000Z' };
  const agent = (id: string, name: string, more: Record<string, unknown> = {}) => ({ id, name, character: 'robot', status: 'idle', provider: 'claude', role: 'worker', permissionMode: 'normal', projectPath: project, skills: [], ...at, ...more });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lead', 'Lead', { role: 'orchestrator' }),
    agent('writer', 'Writer', { savedPrompt: 'You keep the parser.' }),
    ...Array.from({ length: 22 }, (_, i) => agent(`eeee5555-0000-4000-8000-0000000010${String(i).padStart(2, '0')}`, `Teammate ${i}`)),
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const port = apiPort(31987);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = {};
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', d => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', d => fs.appendFileSync(appLog, d));
    await app.firstWindow();
    for (const id of ['writer', 'lead']) {
      const who = await app.evaluate((_e, { dist, id }) => {
        const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
        return { token: tokens.mintRunToken(id).token as string, instance: tokens.tarsInstanceId() as string };
      }, { dist, id });
      const run = (file: string, args: string[]) => {
        const done = spawnSync(file, args, {
          input: JSON.stringify({ session_id: `session-${id}`, cwd: project, source: 'startup', hook_event_name: 'SessionStart' }), encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024 * 1024,
          env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_AGENT_ID: id, CLAUDE_PROJECT_PATH: project, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: who.token, TARS_INSTANCE_ID: who.instance },
        });
        return (JSON.parse(done.stdout) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext ?? '';
      };
      const text = run('bash', [path.resolve('hooks', 'session-start.sh')]);
      const node = run(process.execPath, [path.resolve('hooks', 'tars-hook.mjs'), 'session-start']);
      const sections = [...text.matchAll(/^## .*$/gm)].map(m => m[0].replace(project, '<project>'));
      values[id] = { characters: text.length, node: node.length, same: node === text, sections };
      recordValues(values);

      expect.soft(text.length, `1: ${id}, what the hook hands Claude Code`).toBeLessThanOrEqual(CAP);
      const where = (heading: string) => sections.findIndex(s => s.startsWith(heading));
      const team = where('## Your team');
      expect.soft(team, `2: ${id}'s team`).toBeGreaterThan(0);
      for (const heading of [...(id === 'writer' ? ['## Your role', '## Working rules'] : ['## Orchestration rules']), '## How Tars works']) {
        expect.soft(where(heading), `2: ${id}, ${heading}`).toBeGreaterThanOrEqual(0);
        expect.soft(where(heading), `2: ${id}, ${heading} before the team`).toBeLessThan(team);
      }
      if (id === 'writer') {
        expect.soft(text, '3: the notes left out').toMatch(/## Project memory: \d+ more files not included here/);
        expect.soft(text, '3: their folder').toContain(memory);
      }
      expect.soft(node, `4: ${id}, the Node hook`).toBe(text);
    }
  } finally {
    await app?.close().catch(() => {});
    await removeHome(home);
  }
});
