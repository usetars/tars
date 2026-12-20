import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A codex agent on an inference endpoint starts without the connectors of the user's ChatGPT account (BAC-1047).
 * Codex hands a model it does not know every tool whole, the connectors' among them ("apps": Gmail, GitHub, ChatGPT
 * Space): 215 definitions, some 80,000 tokens of each first request (measured on 20/12, codex 0.178), and an endpoint's
 * model could read and send the user's mail. `-c features.apps=false`, for this run only.
 *
 * The ways it fails, written before the code:
 * 1. A start on an endpoint without it: fresh, resumed or forked, in some permission mode, or an orchestrator's.
 * 2. An agent on the user's own account, or on a key of theirs, loses its connectors.
 * 3. A codex that does not know the feature is handed it: 0.178 refuses a feature it does not know given by `-c`
 *    ("unknown configuration field", exit 1, measured on 20/12; 0.50 to 0.170 ignore it), and every agent on an endpoint
 *    would die at launch the day a codex drops this one.
 * 4. A codex with no `features` command is asked `features list`: it would take the words for a prompt.
 * 5. A codex known to have features, or not known at all, that did not say which: the connectors stay, silently. It is
 *    handed the cut: the codex that refuses an unknown feature are recent ones, which have this one.
 * 6. Codex is asked again at each launch, or an answer it failed to give is kept for good.
 * 7. It stands where codex does not read it: before `resume`, or after the prompt.
 * 8. `codex exec`, which no agent on an endpoint runs, changes.
 * 9. `connectors`, the old name 0.178 still takes, is set true by a repository or the user, and wins over `apps` (I1).
 * 10. That name is handed to a codex that refuses it, or the cut is left out with no word in the log (I2).
 * The user's config.toml left as it is, the connectors gone from a real codex's request, and each path of the app that
 * starts one: e2e/codex-endpoint-no-connectors.spec.ts.
 */

const onEndpoint = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock('../../../electron/services/traces-runtime', async (original) => ({
  ...(await original<typeof import('../../../electron/services/traces-runtime')>()),
  endpointLaunchForAgent: (id: string | undefined) => (id && onEndpoint.ids.has(id)
    ? { args: ['-c', 'model_provider="tars-endpoint"'], env: {}, tokenVars: [], given: { contextWindow: null, outputCap: null, autoCompaction: 'on' } }
    : null),
}));

import { CodexProvider } from '../../../electron/providers/codex-provider';

const CUT = 'features.apps=false';
const OLD = 'features.connectors=false';
const ASK = `-c ${OLD} features list`;
const SESSION = '01a14fb7-9e95-7c81-8980-2b82c8316805';
const HELP = `Codex CLI

Commands:
  resume            Resume a previous interactive session
  features          Inspect feature flags

Options:
      --dangerously-bypass-approvals-and-sandbox
      --no-daemon`;
const HELP_OLD = HELP.replace(/^ {2}features.*\n/m, '');
const LIST = 'apply_patch_freeform                     removed            false\napps                                     stable             true\nplugins                                  stable             true';
const LIST_WITHOUT = 'plugins                                  stable             true\napps_mcp_path_override                   removed            false';

const provider = new CodexProvider();

/** A codex that answers --help and `features list`, and keeps every way it was asked. `list` null: it fails, saying nothing. */
function fakeCodex(help: string, list: string | null): { bin: string; asked: () => string[]; answer: (l: string) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-codex-apps-'));
  const bin = path.join(dir, 'codex');
  const asked = path.join(dir, 'asked');
  const listed = path.join(dir, 'list');
  if (list !== null) fs.writeFileSync(listed, `${list}\n`);
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${asked}'\n[ "$1" = -c ] && { [ -f '${dir}/refuses' ] && exit 1; shift 2; }\nif [ "$1" = features ]; then [ -f '${listed}' ] || exit 101; cat '${listed}'; exit 0; fi\ncat <<'EOF'\n${help}\nEOF\n`, { mode: 0o755 });
  return { bin, asked: () => (fs.existsSync(asked) ? fs.readFileSync(asked, 'utf8').trim().split('\n') : []), answer: l => fs.writeFileSync(listed, `${l}\n`) };
}

const line = (bin: string, more: Record<string, unknown> = {}) => provider.buildInteractiveCommand({ binaryPath: bin, prompt: 'the task', agentId: 'on-endpoint', ...more });

beforeEach(() => { onEndpoint.ids = new Set(['on-endpoint']); });

describe("a codex agent on an endpoint and the user's ChatGPT connectors", () => {
  it('1 and 7. starts without them, fresh, resumed or forked, in every mode, worker or orchestrator', async () => {
    const { bin } = fakeCodex(HELP, LIST);
    await provider.prepareLaunch(bin);
    for (const permissionMode of ['normal', 'auto', 'bypass', undefined]) {
      for (const orchestratorMode of [false, true]) {
        for (const session of [{}, { resumeSessionId: SESSION }, { resumeSessionId: SESSION, forkSession: true }]) {
          const built = line(bin, { permissionMode, orchestratorMode, ...session });
          const at = built.indexOf(CUT);
          expect(at, built).toBeGreaterThan(0);
          expect(built.slice(0, at)).toMatch(/ '?-c'? '?$/);
          expect(at).toBeLessThan(built.lastIndexOf("'the task'"));
          if ('resumeSessionId' in session) expect(at).toBeGreaterThan(built.search(/ (?:resume|fork) /));
        }
      }
    }
  });

  it("2. an agent on the user's own account keeps them", async () => {
    const { bin } = fakeCodex(HELP, LIST);
    await provider.prepareLaunch(bin);
    expect(line(bin, { agentId: 'on-the-account' })).not.toContain('features.apps');
    expect(line(bin, { agentId: undefined })).not.toContain('features.apps');
  });

  it('3. a codex that does not name the feature is not handed it', async () => {
    const { bin, asked } = fakeCodex(HELP, LIST_WITHOUT);
    await provider.prepareLaunch(bin);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(line(bin) + line(bin)).not.toContain('features.');
    expect(warn.mock.calls.filter(c => /ChatGPT connectors/.test(String(c[0]))), '10: said once').toHaveLength(1);
    warn.mockRestore();
    expect(asked()).toEqual(['--help', ASK]);
  });

  it('4. a codex with no features command is never asked for them, nor handed this one', async () => {
    const { bin, asked } = fakeCodex(HELP_OLD, LIST);
    await provider.prepareLaunch(bin);
    expect(asked()).toEqual(['--help']);
    expect(line(bin)).not.toContain('features.apps');
  });

  it('5 and 6. a codex that did not say which it has is handed the cut, and asked again at the next launch', async () => {
    const { bin, asked, answer } = fakeCodex(HELP, null);
    await provider.prepareLaunch(bin);
    expect(line(bin)).toContain(CUT);
    expect(line(bin), 'its flags are known all the same').toContain('--no-daemon');
    answer(LIST_WITHOUT);
    await provider.prepareLaunch(bin);
    expect(asked()).toEqual(['--help', ASK, 'features list', ASK]);
    expect(line(bin)).not.toContain('features.apps');
    expect(line(path.join(os.tmpdir(), 'no-such-codex-for-bac-1047')), 'a codex that answered nothing').toContain(CUT);
  });

  it('6. asked once per binary', async () => {
    const { bin, asked } = fakeCodex(HELP, LIST);
    await Promise.all([provider.prepareLaunch(bin), provider.prepareLaunch(bin)]);
    await provider.prepareLaunch(bin);
    expect(asked()).toEqual(['--help', ASK]);
  });

  it('9 and 10. the old name is off too, but for a codex that refuses it', async () => {
    const { bin } = fakeCodex(HELP, LIST);
    await provider.prepareLaunch(bin);
    expect(line(bin)).toContain(OLD);
    const strict = fakeCodex(HELP, LIST);
    fs.writeFileSync(path.join(path.dirname(strict.bin), 'refuses'), '');
    await provider.prepareLaunch(strict.bin);
    expect(line(strict.bin)).toContain(CUT);
    expect(line(strict.bin)).not.toContain(OLD);
  });

  it('8. codex exec stays as it is', async () => {
    const { bin } = fakeCodex(HELP, LIST);
    await provider.prepareLaunch(bin);
    expect(provider.buildOneShotCommand({ binaryPath: bin, prompt: 'the task' })).not.toContain('features.apps');
  });
});
