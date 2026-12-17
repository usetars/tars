import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A worker's question, answered by its lead, end to end in the real app (BAC-906; services/lead-answers.ts,
 * services/screen-questions.ts, the owner's decision of 17/12).
 *
 * Two stand-ins, each a real process in its agent's terminal with its own token:
 * - "Codex Worker", provider codex, in normal mode: e2e/fake-codex.mjs, codex 0.163 as measured, which writes its
 *   session where codex does (so codex-sessions.ts sees its turn and its wait on an approval, as for the real one) and
 *   asks in codex's own dialog before `echo <tag>`; Enter or y runs it, Esc or n refuses it.
 * - "Lead", the project's orchestrator: it asks Tars for its workers' questions (GET /api/worker-questions, what
 *   worker_questions calls), writes what it read, and allows that one question by its fingerprint (POST .../answer,
 *   what answer_worker_question calls).
 *
 * How it can fail, written before the code:
 * 1. the lead finds no question, or reads one line rather than the dialog whole;
 * 2. the lead's allow is refused, or reaches nothing: no key is typed into the worker's terminal;
 * 3. a key other than the choice decided is typed (the choice that ends codex's turn, Esc): codex refuses it, and
 *    its turn ends on "did not run";
 * 4. the decision is not in the register, with the lead's name, the fingerprint and `typed`;
 * 5. the worker's lead is not named on its question, or an uncaught error in the page.
 * The lead stand-in answers only once the test has seen the question name it (the file `go`): answering at once, it
 * took the question away within a second, between two of the test's looks a second apart, and 5 read null for 60 s
 * while 1 to 4 had passed (run b906-all, 17/12).
 * Red before the change: 1 (no route).
 * The artefact: values.json (what the lead read, its answer, the register, what codex answered).
 */

/** e2e/fake-codex.mjs, codex 0.163 as measured: in normal mode it asks before a command in codex's own dialog. */
function worker(home: string): string {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const codex = path.join(bin, 'codex');
  fs.writeFileSync(codex, `#!${process.execPath}\nprocess.env.FAKE_CODEX_LOG = ${JSON.stringify(path.join(home, 'codex.jsonl'))};\nimport(${JSON.stringify(path.resolve('e2e', 'fake-codex.mjs'))});\n`, { mode: 0o755 });
  return codex;
}

/** What codex wrote at the end of its turns, from its own session files. */
function answers(home: string): string[] {
  const found: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.jsonl')) {
        for (const line of fs.readFileSync(path.join(d, e.name), 'utf8').split('\n')) {
          try { const j = JSON.parse(line); if (j.payload?.type === 'task_complete') found.push(j.payload.last_agent_message); } catch { /* a partial line */ }
        }
      }
    }
  };
  walk(path.join(home, '.codex', 'sessions'));
  return found;
}

function lead(home: string): string {
  return writeNodeCli(path.join(home, 'lead-standin.cjs'), [
    "const fs = require('fs'); const path = require('path');",
    `const dir = ${JSON.stringify(home)};`,
    "const call = (route, method, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, { method,",
    "  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  ...(body ? { body: JSON.stringify(body) } : {}) }).then(async r => ({ status: r.status, body: await r.json() }));",
    "process.stdout.write('lead ready\\r\\n');",
    "(async () => {",
    "  for (let i = 0; i < 240; i++) {",
    "    const read = await call('/api/worker-questions', 'GET');",
    "    const q = (read.body.questions || [])[0];",
    "    if (q && fs.existsSync(path.join(dir, 'go'))) {",
    "      fs.writeFileSync(path.join(dir, 'read.json'), JSON.stringify(read));",
    "      const answer = await call('/api/worker-questions/' + q.workerId + '/answer', 'POST', { decision: 'allow', fingerprint: q.fingerprint });",
    "      fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify(answer));",
    "      return;",
    "    }",
    "    await new Promise(r => setTimeout(r, 500));",
    "  }",
    "})();",
    "process.stdin.resume();",
    '',
  ].join('\n'));
}

test('a codex worker\'s approval is read whole by its lead, allowed by it, and typed as codex\'s own choice', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-lead-answers-'));
  const project = path.join(home, 'projects', 'harbor');
  fs.mkdirSync(project, { recursive: true });
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const at = '2026-12-17T08:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { id: 'lead', name: 'Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', permissionMode: 'bypass', projectPath: project, skills: [], cliPath: lead(home), createdAt: at, lastActivity: at },
    { id: 'cx', name: 'Codex Worker', character: 'robot', provider: 'codex', status: 'idle', role: 'worker', permissionMode: 'normal', projectPath: project, skills: [], createdAt: at, lastActivity: at },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex: worker(home) } }));
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31677), DOROTHY_E2E: '1' },
  });
  // The main process's own lines, for a run that fails: what codex-sessions posted, what was held.
  const appLog = test.info().outputPath('app.log');
  app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
  app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
  let shown: Awaited<ReturnType<typeof app.firstWindow>> | undefined;
  try {
    const page = await app.firstWindow();
    shown = page;
    listenForErrors(page, errors);
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.electronAPI);
    await page.evaluate(() => window.electronAPI!.agent!.start({ id: 'lead', prompt: '' } as never));
    await page.evaluate(() => window.electronAPI!.agent!.start({ id: 'cx', prompt: 'Please APPROVE lead7tag' } as never));

    // 5. The question names its lead.
    await expect.poll(async () => page.evaluate(async () => ((await window.electronAPI!.agent!.get('cx')) as { permissionAsk?: { chef?: { id: string } } } | null)?.permissionAsk?.chef?.id ?? null), { timeout: 60_000 }).toBe('lead');
    // The lead has not answered yet: it waits for this.
    expect(fs.existsSync(path.join(home, 'answer.json'))).toBe(false);
    fs.writeFileSync(path.join(home, 'go'), '');
    // 1. Read whole; 2. allowed; 3. only its choice typed.
    await expect.poll(() => fs.existsSync(path.join(home, 'answer.json')), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => answers(home), { timeout: 30_000 }).toContain('ran echo lead7tag');
    const read = JSON.parse(fs.readFileSync(path.join(home, 'read.json'), 'utf8'));
    const answer = JSON.parse(fs.readFileSync(path.join(home, 'answer.json'), 'utf8'));
    // The decision goes in the register once Tars has seen codex take the key, which may be after codex answered.
    const decisions = () => page.evaluate(() => (window.electronAPI!.agent as unknown as { permissionDecisions: (o: unknown) => Promise<unknown[]> }).permissionDecisions({ agentId: 'cx' }));
    await expect.poll(async () => (await decisions()).length, { timeout: 30_000 }).toBeGreaterThan(0);
    const register = await decisions();
    recordValues({ read, answer, codexAnswers: answers(home), register, errors });
    const q = read.body.questions[0];
    expect(q).toMatchObject({ workerId: 'cx', cli: 'codex', answerVia: 'typed' });
    expect(q.fields.dialog).toContain('$ echo lead7tag');
    expect(q.fields.dialog).toContain('No, and tell Codex what to do differently');
    expect(answer).toEqual({ status: 200, body: { success: true } });
    // 4. In the register.
    expect(register[0]).toMatchObject({ agentId: 'cx', decision: 'allow', by: { kind: 'chef', id: 'lead', name: 'Lead' }, delivered: 'typed', fingerprint: q.fingerprint });
    expect(errors).toEqual([]);
  } catch (err) {
    // What the agents were at, and what codex logged, beside the failure.
    const fleet = shown ? await shown.evaluate(() => window.electronAPI!.agent!.list()).catch(() => null) : null;
    recordValues({
      failedWith: String(err), codexLog: fs.existsSync(path.join(home, 'codex.jsonl')) ? fs.readFileSync(path.join(home, 'codex.jsonl'), 'utf8').split('\n').slice(-30) : null,
      fleet: (fleet as Array<Record<string, unknown>> | null)?.map((a) => ({ id: a.id, status: a.status, waitingReason: a.waitingReason, permissionAsk: a.permissionAsk ?? null, permissionMode: a.permissionMode, role: a.role, cliRunning: a.cliRunning })),
    });
    throw err;
  } finally {
    await app.close();
    await removeHome(home);
  }
});
