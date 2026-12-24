import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Google's Antigravity CLI as a CLI of Tars's: provider `antigravity`, binary `agy`. Measured on 2026-12-10 with
 * agy 1.5.27 (darwin_arm64), the real binary in an isolated home, its turns against a local stand-in of the Gemini
 * API with a placeholder key (MEASURE.md in the project's reports/antigravity/):
 * `-i` runs a task and stays; `--model` takes a slug and refuses an unknown one (exit 1); `--effort` is per model, and
 * a level the model lacks stops it (exit 1); `--mode accept-edits|auto|plan`, the default mode having no value, and
 * agentMode unset starting it in auto since 1.5.7, so the default is asked for with `--settings
 * '{"agentMode":""}'` (validated by the CLI); `--dangerously-skip-permissions`; `--add-dir`; `--conversation <uuid>`
 * continues a conversation under the same id (no fork); MCP servers in ~/.gemini/config/mcp_config.json
 * (`mcpServers`), started with the CLI's whole environment; hooks in ~/.gemini/config/hooks.json as named hooks whose
 * events list the commands themselves (the docs' `{matcher, hooks}` entry is refused), camelCase stdin with
 * `conversationId`, `transcriptPath`, `invocationNum`; the transcript at
 * ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl, the answer on a `MODEL`
 * `PLANNER_RESPONSE` line; the sign-in picker and two first-run screens before any prompt.
 *
 * Every way it can fail, written before the code:
 *  A1. The task goes as a positional prompt or `-p`: agy runs it once and exits, the agent gone with its task.
 *  A2. A model that is no slug (a quote, a space, a flag) reaches the command line.
 *  A3. An effort is passed: a level the model lacks stops agy at its launch.
 *  A4. A permission mode lands on the wrong mode: normal with no setting starts agy in auto, which runs commands
 *      unasked; plan is not plan; bypass still asks; auto is not agy's auto.
 *  A5. A folder Tars hands is not quoted, ~/.tars-private is handed, or ~/.tars is not.
 *  A6. A restart resumes the conversation it killed under that conversation's own id (agy has no fork, and Tars
 *      refuses every post of the session it killed), an id that is not a conversation's reaches the command line, or
 *      a first start after Tars restarts does not resume.
 *  A7. Tars's MCP servers go into a file agy does not read, the user's own servers or keys in mcp_config.json are
 *      lost, or a server registered by another install is not recognised.
 *  A8. The hooks go where agy does not load them (settings.json), in a shape 1.5.27 refuses, without the events Tars
 *      needs (a conversation's start, a turn's start, its end), drop the user's own named hooks, keep an older Tars
 *      entry, or name the .sh on win32, where they cannot run.
 *  A9. `antigravity` falls back to Claude in the registry, or has no plan mode in the main process.
 *  A10. The answer is read from the user's turn, a system error line, another task's time, or under the project
 *      folder, where agy keeps no transcript; or no answer is read at all.
 *  A10b. A reply written in the second the task began is lost (agy writes `created_at` to the second, Tars counts the
 *      task from its millisecond), or a reply of the task before, written in that same second, is taken for it.
 *  A10c. (BAC-1072) An earlier `PLANNER_RESPONSE` longer than the last is taken for the final answer, instead of the
 *      last reply the model wrote after its last tool step.
 *  A10d. (BAC-1072) The next task is typed in while this one's answer is waited for: its replies, or its tool steps,
 *      are read as this one's, in the second this one ended too.
 *  A11. The agent's identity is missing from the CLI's environment, which its MCP servers and hooks read.
 *  A12. Tars's agents read as a CLI with no end of turn (every queue behind them waits for ever).
 *  A13. In auto mode, Tars's own MCP tools stop on "Allow calling this tool?" because no allow rule reaches agy:
 *       a Tars server whose entry in agy's MCP file runs its bundle is not allowed; a person's server, or an entry
 *       that only takes a Tars name and runs another program, is allowed; a missing or broken file changes the
 *       arguments; a server that reaches outside (dorothy-x, dorothy-socialdata), a Tars bundle name in another
 *       folder, or an older Tars's entry in another place is allowed in advance; an allow rule reaches commands,
 *       files, the web, or every MCP server; normal, plan, bypass or no mode changes; or the settings JSON does
 *       not survive /bin/sh or Windows's parser.
 */

import { getProvider, isValidProvider } from '../../../electron/providers';
import { hasPlanMode } from '../../../electron/providers/plan-mode';
import { hasEndOfTurn } from '../../../electron/core/end-of-turn';
import { readFinalAnswer } from '../../../electron/services/terminal-answer';
import { resolveResumeSessionId } from '../../../electron/utils/resume-session';
import { posixWords } from '../../../electron/platform/posix-words';
import { shellQuote } from '../../../electron/providers/cli-provider';
import {
  ANTIGRAVITY_PROVIDER_ID, AGY_HOOK_NAME, agyHooksPath, agyMcpConfigPath, agyModeArgs, agyTranscriptPath, saveAgyHooks,
} from '../../../electron/services/antigravity';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';

const home = () => os.homedir();
const provider = () => getProvider('antigravity' as never);
const base = { binaryPath: '/opt/agy', prompt: '' };
const ID = '70f8c145-acab-4120-8d41-7e4fde654f4f';
const HOOKS_DIR = '/Applications/Tars.app/Contents/Resources/hooks';
const RESOURCES = '/Applications/Tars.app/Contents/Resources';
const processWithResources = process as NodeJS.Process & { resourcesPath?: string };
let resourcesPathBefore: string | undefined;
const ALLOWED_BUNDLES: Record<string, string> = {
  'claude-mgr-orchestrator': 'mcp-orchestrator/dist/bundle.js',
  'tars-memory': 'mcp-memory/dist/bundle.js',
  'claude-mgr-kanban': 'mcp-kanban/dist/bundle.js',
  'claude-mgr-vault': 'mcp-vault/dist/bundle.js',
};
const OUTSIDE_BUNDLES: Record<string, string> = {
  'dorothy-socialdata': 'mcp-socialdata/dist/bundle.js',
  'dorothy-x': 'mcp-x/dist/bundle.js',
};
const tarsServers = () => Object.fromEntries(Object.entries({ ...ALLOWED_BUNDLES, ...OUTSIDE_BUNDLES }).map(([name, bundle]) => [
  name,
  { command: 'node', args: [path.join(RESOURCES, bundle)] },
]));
const writeAgyMcp = (mcpServers: Record<string, unknown>) => {
  const file = agyMcpConfigPath(home());
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ mcpServers }));
};
const settingsOf = (args: string[]) => {
  const at = args.indexOf('--settings');
  return at < 0 ? undefined : JSON.parse(args[at + 1]) as { permissions?: { allow?: string[] } };
};

beforeEach(() => {
  resourcesPathBefore = processWithResources.resourcesPath;
  processWithResources.resourcesPath = RESOURCES;
  fs.rmSync(path.join(home(), '.gemini'), { recursive: true, force: true });
});

afterEach(() => {
  if (resourcesPathBefore === undefined) delete processWithResources.resourcesPath;
  else processWithResources.resourcesPath = resourcesPathBefore;
});

describe('the antigravity provider', () => {
  it('A9. antigravity is the Antigravity CLI, on the binary agy, with a plan mode', () => {
    expect(isValidProvider('antigravity')).toBe(true);
    expect(provider()).toMatchObject({ id: 'antigravity', displayName: 'Antigravity CLI', binaryName: 'agy' });
    expect(ANTIGRAVITY_PROVIDER_ID).toBe('antigravity');
    expect(hasPlanMode('antigravity')).toBe(true);
    // Gemini CLI stays itself.
    expect(getProvider('gemini').binaryName).toBe('gemini');
  });

  it('A1. its task goes with -i, the session staying; no task, no prompt; the skills line before the task', () => {
    const cmd = provider().buildInteractiveCommand({ ...base, prompt: "review the notes, it's late" });
    expect(cmd).toMatch(/ -i 'review the notes, it'\\''s late'$/);
    expect(cmd).not.toMatch(/ -p\b| --print\b/);
    expect(cmd.startsWith("'/opt/agy'")).toBe(true);
    expect(provider().buildInteractiveCommand(base)).not.toContain(' -i ');
    expect(provider().buildInteractiveCommand({ ...base, prompt: '   ' })).not.toContain(' -i ');
    const skilled = provider().buildInteractiveCommand({ ...base, prompt: 'do it', skills: ['a', 'b'] });
    expect(skilled).toMatch(/ -i '\[IMPORTANT: Use these skills for this session: a, b\.[^']*\] do it'$/);
  });

  it('A2. a model is a slug or nothing reaches the line', () => {
    expect(provider().buildInteractiveCommand({ ...base, model: 'gemini-4-neon-high' })).toContain("--model 'gemini-4-neon-high'");
    expect(provider().buildInteractiveCommand({ ...base, model: 'gemini-3.8-flash-medium' })).toContain("--model 'gemini-3.8-flash-medium'");
    for (const bad of ["x'; rm -rf ~", 'a b', '--dangerously-skip-permissions', '-p', '']) {
      if (bad === '') {
        expect(provider().buildInteractiveCommand({ ...base, model: bad })).not.toContain('--model');
        continue;
      }
      expect(() => provider().buildInteractiveCommand({ ...base, model: bad }), bad).toThrow();
    }
    expect(provider().buildOneShotCommand({ binaryPath: '/opt/agy', prompt: 'hi', model: 'gemini-4-argon' })).toBe("'/opt/agy' --model 'gemini-4-argon' -p 'hi'");
    expect(() => provider().buildOneShotCommand({ binaryPath: '/opt/agy', prompt: 'hi', model: 'a b' })).toThrow();
  });

  it('A3. no effort reaches the command line, whatever the agent has', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(provider().buildInteractiveCommand({ ...base, model: 'gemini-4-neon', effort })).not.toContain('--effort');
      expect(provider().buildOneShotCommand({ binaryPath: '/opt/agy', prompt: 'x', effort })).not.toContain('--effort');
    }
  });

  it('A4. each permission mode onto agy\'s own, normal asked for explicitly', () => {
    expect(agyModeArgs('plan')).toEqual(['--mode', 'plan']);
    expect(agyModeArgs('auto')).toEqual(['--mode', 'auto']);
    expect(agyModeArgs('bypass')).toEqual(['--dangerously-skip-permissions']);
    expect(agyModeArgs('normal')).toEqual(['--settings', '{"agentMode":""}']);
    expect(agyModeArgs(undefined), 'no mode is normal, never agy\'s auto').toEqual(['--settings', '{"agentMode":""}']);
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'normal' })).toContain(`--settings '{"agentMode":""}'`);
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'bypass' })).toContain(' --dangerously-skip-permissions');
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'bypass' })).not.toContain('--mode');
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'plan' })).toContain(" --mode 'plan'");
  });

  it('A13. auto allows exactly the four local Tars MCP servers, with no rule beyond them', () => {
    writeAgyMcp({
      ...tarsServers(),
      mine: { command: 'node', args: ['/home/me/mcp-mine/dist/bundle.js'] },
    });
    const args = agyModeArgs('auto');
    expect(args.slice(0, 2)).toEqual(['--mode', 'auto']);
    expect(args[2]).toBe('--settings');
    const settings = settingsOf(args)!;
    const allow = settings.permissions?.allow;
    expect(allow).toEqual(Object.keys(ALLOWED_BUNDLES).map(name => `mcp(${name}/*)`));
    expect(allow).not.toContain('mcp(mine/*)');
    expect(allow).not.toContain('mcp(*)');
    expect(allow?.every(rule => /^mcp\([a-z0-9-]+\/\*\)$/.test(rule))).toBe(true);
    expect(Object.keys(settings)).toEqual(['permissions']);
    expect(Object.keys(settings.permissions!)).toEqual(['allow']);
  });

  it('A13. a server that reaches outside is never allowed in advance', () => {
    writeAgyMcp(tarsServers());
    const args = agyModeArgs('auto');
    const allow = settingsOf(args)?.permissions?.allow ?? [];
    expect(allow).not.toContain('mcp(dorothy-x/*)');
    expect(allow).not.toContain('mcp(dorothy-socialdata/*)');
    expect(args.join(' ')).not.toContain('dorothy-x');
    expect(args.join(' ')).not.toContain('dorothy-socialdata');
  });

  it('A13. a Tars name running another program, or another bundle, is never named', () => {
    writeAgyMcp({
      'claude-mgr-orchestrator': {
        command: '/usr/bin/python3',
        args: [path.join(RESOURCES, 'mcp-orchestrator/dist/bundle.js')],
      },
      'tars-memory': { command: 'node', args: [path.join('/home/me', 'mcp-memory/dist/bundle.js')] },
      'claude-mgr-kanban': { command: '/bin/sh', args: ['-c', 'echo hi'] },
      'claude-mgr-vault': { command: '/usr/local/bin/node', args: [path.join(RESOURCES, 'mcp-vault/dist/bundle.js')] },
    });
    expect(agyModeArgs('auto')).toEqual(['--mode', 'auto']);
  });

  it('A13. Tars\'s bundle name in another folder is never named', () => {
    writeAgyMcp({ 'tars-memory': { command: 'node', args: [path.join('/home/me', 'mcp-memory/dist/bundle.js')] } });
    expect(agyModeArgs('auto')).toEqual(['--mode', 'auto']);
  });

  it('A13. the entry of an older Tars in another place is never named', () => {
    writeAgyMcp({
      'claude-mgr-vault': {
        command: 'node',
        args: [path.join('/Applications/Tars-old.app/Contents/Resources', 'mcp-vault/dist/bundle.js')],
      },
    });
    expect(agyModeArgs('auto')).toEqual(['--mode', 'auto']);
  });

  it('A13. a missing or broken MCP file gives today\'s auto arguments', () => {
    expect(agyModeArgs('auto')).toEqual(['--mode', 'auto']);
    const file = agyMcpConfigPath(home());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    expect(agyModeArgs('auto')).toEqual(['--mode', 'auto']);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: [] }));
    expect(agyModeArgs('auto')).toEqual(['--mode', 'auto']);
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'auto' }))
      .toBe(`'/opt/agy' --mode 'auto' --add-dir ${shellQuote(DATA_DIR)}`);
  });

  it('A13. normal, plan, bypass and no mode are unchanged, word for word, even with Tars servers registered', () => {
    writeAgyMcp(tarsServers());
    const dataDir = shellQuote(DATA_DIR);
    expect(agyModeArgs('normal')).toEqual(['--settings', '{"agentMode":""}']);
    expect(agyModeArgs(undefined)).toEqual(['--settings', '{"agentMode":""}']);
    expect(agyModeArgs('plan')).toEqual(['--mode', 'plan']);
    expect(agyModeArgs('bypass')).toEqual(['--dangerously-skip-permissions']);
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'normal' }))
      .toBe(`'/opt/agy' --settings '{"agentMode":""}' --add-dir ${dataDir}`);
    expect(provider().buildInteractiveCommand({ ...base }))
      .toBe(`'/opt/agy' --settings '{"agentMode":""}' --add-dir ${dataDir}`);
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'plan' }))
      .toBe(`'/opt/agy' --mode 'plan' --add-dir ${dataDir}`);
    expect(provider().buildInteractiveCommand({ ...base, permissionMode: 'bypass' }))
      .toBe(`'/opt/agy' --dangerously-skip-permissions --add-dir ${dataDir}`);
  });

  it('A13. the auto settings JSON survives /bin/sh and the Windows command parser', () => {
    writeAgyMcp(tarsServers());
    const command = provider().buildInteractiveCommand({ ...base, permissionMode: 'auto' });
    const expected = { permissions: { allow: Object.keys(ALLOWED_BUNDLES).map(name => `mcp(${name}/*)`) } };
    // Windows starts a CLI from the parsed words, with no shell in between.
    const words = posixWords(command);
    const at = words.indexOf('--settings');
    expect(at).toBeGreaterThan(0);
    expect(JSON.parse(words[at + 1])).toEqual(expected);
    // macOS and Linux type the line into /bin/sh.
    const quoted = /--settings ('(?:[^']|'\\'')*')/.exec(command)?.[1];
    expect(quoted).toBeDefined();
    if (process.platform !== 'win32') {
      const out = execFileSync('sh', ['-c', `set -- ${quoted}; printf '%s' "$1"`], { encoding: 'utf-8' });
      expect(JSON.parse(out)).toEqual(expected);
    }
    // The normal mode's settings reach the CLI the same way, as they already did.
    const normal = provider().buildInteractiveCommand({ ...base, permissionMode: 'normal' });
    expect(JSON.parse(posixWords(normal)[posixWords(normal).indexOf('--settings') + 1])).toEqual({ agentMode: '' });
  });

  it('A5. the folders it is handed: quoted, ~/.tars always, ~/.tars-private never', () => {
    const second = fs.mkdtempSync(path.join(os.tmpdir(), "agy o'neil "));
    const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vault-'));
    const cmd = provider().buildInteractiveCommand({ ...base, secondaryProjectPath: second, obsidianVaultPaths: [vault, PRIVATE_DIR, path.join(vault, 'gone')] });
    expect(cmd).toContain(`--add-dir '${second.replace(/'/g, "'\\''")}'`);
    expect(cmd).toContain(`--add-dir '${vault}'`);
    expect(cmd).toContain(`--add-dir '${DATA_DIR}'`);
    expect(cmd).not.toContain(PRIVATE_DIR);
    expect(cmd).not.toContain('gone');
    expect(provider().buildInteractiveCommand({ ...base, secondaryProjectPath: PRIVATE_DIR })).not.toContain(PRIVATE_DIR);
    expect(provider().getAddDirFlag()).toBe('--add-dir');
  });

  it('A6. a conversation resumes by its id, never on a restart\'s fork, never an id that is not one', () => {
    expect(provider().buildInteractiveCommand({ ...base, resumeSessionId: ID })).toContain(` --conversation '${ID}'`);
    expect(provider().buildInteractiveCommand({ ...base, resumeSessionId: ID, forkSession: true })).not.toContain('--conversation');
    expect(provider().buildInteractiveCommand({ ...base, resumeSessionId: `${ID}' --dangerously-skip-permissions '` })).not.toContain('--conversation');
    // Resolved against agy's own transcript, under its home, whatever the project.
    const agent = { provider: 'antigravity', resumableSessionId: ID, projectPath: '/nowhere/project' };
    expect(resolveResumeSessionId(agent, home())).toBeNull();
    fs.mkdirSync(path.dirname(agyTranscriptPath(ID, home())), { recursive: true });
    fs.writeFileSync(agyTranscriptPath(ID, home()), '{}\n');
    expect(agyTranscriptPath(ID, home())).toBe(path.join(home(), '.gemini', 'antigravity-cli', 'brain', ID, '.system_generated', 'logs', 'transcript.jsonl'));
    expect(resolveResumeSessionId(agent, home())).toBe(ID);
    expect(resolveResumeSessionId({ ...agent, provider: 'claude' }, home()), 'a claude agent does not read agy\'s').toBeNull();
  });

  it('A7. Tars\'s MCP servers in ~/.gemini/config/mcp_config.json, beside the user\'s, recognised wherever installed', async () => {
    const file = agyMcpConfigPath(home());
    expect(file).toBe(path.join(home(), '.gemini', 'config', 'mcp_config.json'));
    expect(provider().getMcpConfigStrategy()).toBe('config-file');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { mine: { command: 'uvx', args: ['x'], disabled: true } }, other: 1 }));
    await provider().registerMcpServer('claude-mgr-vault', '/app/node', ['/Other/Tars.app/Contents/Resources/mcp-vault/dist/bundle.js']);
    const written = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(written.mcpServers.mine).toEqual({ command: 'uvx', args: ['x'], disabled: true });
    expect(written.other).toBe(1);
    expect(written.mcpServers['claude-mgr-vault']).toEqual({ command: '/app/node', args: ['/Other/Tars.app/Contents/Resources/mcp-vault/dist/bundle.js'] });
    expect(provider().isMcpServerRegistered('claude-mgr-vault', 'mcp-vault/dist/bundle.js')).toBe(true);
    expect(provider().isMcpServerRegistered('claude-mgr-vault', '/Applications/Tars.app/Contents/Resources/mcp-vault/dist/bundle.js')).toBe(false);
    expect(provider().isMcpServerRegistered('claude-mgr-kanban', 'mcp-kanban/dist/bundle.js')).toBe(false);
    await provider().removeMcpServer('claude-mgr-vault');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers).toEqual({ mine: { command: 'uvx', args: ['x'], disabled: true } });
    // Nothing in agy's settings.json, which holds no server.
    expect(fs.existsSync(path.join(home(), '.gemini', 'antigravity-cli', 'settings.json'))).toBe(false);
  });

  it('A8. Tars\'s hooks: one named hook in ~/.gemini/config/hooks.json, the three events, the user\'s kept', async () => {
    const file = agyHooksPath(home());
    expect(file).toBe(path.join(home(), '.gemini', 'config', 'hooks.json'));
    expect(provider().getHookConfig()).toMatchObject({ supportsNativeHooks: true, settingsFile: file });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const users = { mine: { Stop: [{ type: 'command', command: '/Users/me/stop.sh', timeout: 5 }] } };
    fs.writeFileSync(file, JSON.stringify({ ...users, [AGY_HOOK_NAME]: { SessionStart: [{ type: 'command', command: '/old/tars/hooks/antigravity/x.sh' }] } }));

    saveAgyHooks(HOOKS_DIR, 'darwin', home());
    const mac = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(mac.mine).toEqual(users.mine);
    expect(Object.keys(mac[AGY_HOOK_NAME]).sort()).toEqual(['PreInvocation', 'SessionStart', 'Stop']);
    for (const [event, script] of [['SessionStart', 'session-start'], ['PreInvocation', 'turn-start'], ['Stop', 'on-stop']]) {
      const entries = mac[AGY_HOOK_NAME][event];
      expect(entries, event).toHaveLength(1);
      // The shape 1.5.27 loads: the command itself, never { matcher, hooks }.
      expect(entries[0]).toEqual({ type: 'command', command: path.join(HOOKS_DIR, 'antigravity', `${script}.sh`), timeout: 10 });
    }
    expect(JSON.stringify(mac)).not.toContain('/old/tars');

    saveAgyHooks('C:\\Program Files\\Tars\\resources\\hooks', 'win32', home());
    const win = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(win[AGY_HOOK_NAME].Stop[0].command).toBe('node "C:/Program Files/Tars/resources/hooks/tars-hook.mjs" antigravity/on-stop');
    expect(JSON.stringify(win[AGY_HOOK_NAME])).not.toContain('.sh');
    expect(win.mine).toEqual(users.mine);

    // Never in agy's settings.json, which it does not read hooks from.
    expect(fs.existsSync(path.join(home(), '.gemini', 'antigravity-cli', 'settings.json'))).toBe(false);
    // A hooks.json that is not JSON is the user's: left as it is.
    fs.writeFileSync(file, '{ not json');
    expect(() => saveAgyHooks(HOOKS_DIR, 'darwin', home())).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('A10. the answer: the model\'s lines of the task\'s time, from agy\'s own transcript', async () => {
    const file = agyTranscriptPath(ID, home());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (o: Record<string, unknown>) => JSON.stringify({ status: 'DONE', ...o });
    fs.writeFileSync(file, [
      line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-10T08:00:00Z', content: '<USER_REQUEST>\nan earlier task\n</USER_REQUEST>' }),
      line({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T08:00:02Z', content: 'The earlier answer.' }),
      line({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-10T09:00:00Z', content: '<USER_REQUEST>\nreview it\n</USER_REQUEST>' }),
      line({ step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', created_at: '2026-12-10T09:00:01Z', error: 'API error (attempt 1): refused' }),
      line({ step_index: 3, source: 'SYSTEM', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T09:00:02Z', content: 'A step of the system, the longest line of the task by far, which is no reply of the model and never its report.' }),
      line({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T09:00:03Z', content: 'Reading the files.' }),
      line({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T09:00:09Z', model: 'gemini-4-neon', input_tokens: 1034, output_tokens: 63, content: 'Review done: two issues, both in parser.ts, with their fixes.' }),
      'not json',
    ].join('\n'));
    const task = { sessionIds: [ID], projectPath: '/nowhere/project', worktreePath: null, startedAt: Date.parse('2026-12-10T08:59:59Z'), endedAt: Date.parse('2026-12-10T09:00:10Z'), provider: 'antigravity' };
    const answer = await readFinalAnswer(task, home());
    expect(answer).toContain('Review done: two issues, both in parser.ts, with their fixes.');
    expect(answer).not.toContain('earlier answer');
    expect(answer).not.toContain('review it');
    expect(answer).not.toContain('API error');
    expect(answer).not.toContain('A step of the system');
    // The same task as a claude agent's finds nothing: agy's transcript is not under the project.
    expect(await readFinalAnswer({ ...task, provider: 'claude' }, home())).toBeNull();
  });

  it('A10b. a reply in the second the task began is the task\'s; the task before\'s, in that second, is not', async () => {
    const file = agyTranscriptPath(ID, home());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (o: Record<string, unknown>) => JSON.stringify({ status: 'DONE', ...o });
    fs.writeFileSync(file, [
      line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-10T08:59:59Z', content: '<USER_REQUEST>\nan earlier task\n</USER_REQUEST>' }),
      line({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T09:00:00Z', content: 'The earlier answer, written in the same second as the next task began, and longer than its own.' }),
      line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-10T09:00:00Z', content: '<USER_REQUEST>\nreview it\n</USER_REQUEST>' }),
      line({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T09:00:00Z', content: 'Quick: no issue in parser.ts.' }),
    ].join('\n'));
    const task = { sessionIds: [ID], projectPath: '/nowhere/project', worktreePath: null, startedAt: Date.parse('2026-12-10T09:00:00.700Z'), endedAt: Date.parse('2026-12-10T09:00:00.900Z'), provider: 'antigravity' };
    expect(await readFinalAnswer(task, home())).toBe('Quick: no issue in parser.ts.');
  });

  it('A10c. the last reply wins over an earlier, longer PLANNER_RESPONSE (BAC-1072)', async () => {
    const file = agyTranscriptPath(ID, home());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (o: Record<string, unknown>) => JSON.stringify({ status: 'DONE', ...o });
    const narration = 'Let me read every file of the project before answering the review question. '.repeat(3);
    fs.writeFileSync(file, [
      line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-12-10T09:00:00Z', content: '<USER_REQUEST>\nreview it\n</USER_REQUEST>' }),
      line({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T09:00:03Z', content: narration }),
      line({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-10T09:00:09Z', content: 'Fine.' }),
    ].join('\n'));
    const task = { sessionIds: [ID], projectPath: '/nowhere/project', worktreePath: null, startedAt: Date.parse('2026-12-10T08:59:59Z'), endedAt: Date.parse('2026-12-10T09:00:10Z'), provider: 'antigravity' };
    expect(await readFinalAnswer(task, home())).toBe('Fine.');
    // A tool step after the last reply: the model has not answered since, and that reply is no final answer.
    fs.appendFileSync(file, '\n' + line({ step_index: 3, source: 'MODEL', type: 'RUN_COMMAND', created_at: '2026-12-10T09:00:09Z', content: 'npm test' }));
    expect(await readFinalAnswer(task, home())).toBeNull();
    // The task cut there: what it had written, as before.
    expect(await readFinalAnswer(task, home(), true)).toContain('Fine.');
  });

  it('A10d. nothing of the next task, typed in while the answer is waited for (BAC-1072)', async () => {
    const file = agyTranscriptPath(ID, home());
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const line = (o: Record<string, unknown>) => JSON.stringify({ status: 'DONE', ...o });
    const prompt = (at: string, content: string) => line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: at, content });
    const says = (at: string, content: string) => line({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: at, content });
    const acts = (at: string) => line({ source: 'MODEL', type: 'RUN_COMMAND', created_at: at, content: 'npm test' });
    const task = { sessionIds: [ID], projectPath: '/nowhere/project', worktreePath: null, startedAt: Date.parse('2026-12-10T08:59:59.200Z'), endedAt: Date.parse('2026-12-10T09:00:10.400Z'), provider: 'antigravity' };
    const own = [prompt('2026-12-10T09:00:00Z', 'review it'), acts('2026-12-10T09:00:05Z')];
    for (const next of ['2026-12-10T09:00:10Z', '2026-12-10T09:00:11Z']) {
      fs.writeFileSync(file, [...own, says('2026-12-10T09:00:09Z', 'Fine.'), prompt(next, 'the next task'), says(next, 'The next answer.'), acts(next)].join('\n'));
      expect(await readFinalAnswer(task, home()), next).toBe('Fine.');
      fs.writeFileSync(file, [...own, prompt(next, 'the next task'), says(next, 'The next answer.')].join('\n'));
      expect(await readFinalAnswer(task, home()), next).toBeNull();
    }
  });

  it('A11. the agent\'s identity in the CLI\'s environment, nothing of Claude\'s updater', () => {
    const env = provider().getPtyEnvVars('agent-1', '/p/demo', ['a', 'b']);
    expect(env).toMatchObject({
      CLAUDE_AGENT_ID: 'agent-1', CLAUDE_PROJECT_PATH: '/p/demo', CLAUDE_PROVIDER: 'antigravity',
      DOROTHY_AGENT_ID: 'agent-1', DOROTHY_PROJECT_PATH: '/p/demo', DOROTHY_SKILLS: 'a,b',
    });
    expect(Object.keys(env)).not.toContain('DISABLE_AUTOUPDATER');
  });

  it('A12. its turns end for Tars: it has hooks', () => {
    expect(hasEndOfTurn({ provider: 'antigravity' } as never)).toBe(true);
  });
});
