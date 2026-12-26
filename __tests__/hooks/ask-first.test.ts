/**
 * Tars's rules in Kilo's configuration (hooks/ask-first.mjs): an edit and a command are asked about, whatever the
 * configuration lets through, the project's own included.
 *
 * Kilo builds an agent's rules from its defaults, then `permission`, then the agent's own `permission`, and the last rule
 * that matches decides (kilo 7.9.0, a fork of OpenCode: agent/agent.ts and permission/index.ts). KILO_PERMISSION is laid
 * over `permission` alone, each key where it already stood. A plugin's `config` hook gets the whole configuration before
 * any agent is built (project/bootstrap.ts, "Plugin can mutate config").
 *
 * How it can fail, written before the code:
 * 1. an agent's own rules, or an agent of the project's, let an edit or a command through;
 * 2. so does a `*` written last, or a key that is a pattern (`ed*`), or one that names a single command;
 * 3. a refusal of the user's becomes a question, which `--auto` answers yes; or a read-only agent may ask to write;
 * 4. another permission changes (reading, the web), or an agent that says nothing of edits gets rules of its own;
 * 5. a refusal of Tars's (an orchestrator on Kilo writes nothing, starts no subagent) is lifted by an agent's rules;
 * 6. a configuration with no rule, or one that is no object, or variables that are not JSON, throws in the program;
 * 7. the program started outside Tars, its variables absent, has its configuration changed by Kilo's plugin;
 * 8. a rule's name is not read as Kilo reads it (packages/core/src/util/wildcard.ts): `bash *` is `bash` too, `\` is `/`,
 *    and capitals are the same letters on Windows alone; or a rule whose value is null, which Kilo skips, counts for one.
 */
import { describe, it, expect } from 'vitest';
import { askFirst } from '../../hooks/ask-first.mjs';
import { createTarsKilo } from '../../hooks/kilo/tars-kilo-core.mjs';

type Rules = Record<string, unknown>;
type Config = { permission?: Rules; agent?: Record<string, { permission?: Rules; [key: string]: unknown }> };

/** What the program decides, by its own code: its default, then `permission`, then the agent's, the last match wins. */
const matches = (input: string, pattern: string) => {
  let escaped = pattern.replaceAll('\\', '/').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  if (escaped.endsWith(' .*')) escaped = `${escaped.slice(0, -3)}( .*)?`;
  return new RegExp(`^${escaped}$`, process.platform === 'win32' ? 'si' : 's').test(input.replaceAll('\\', '/'));
};
const listed = (rules: Rules = {}) => Object.entries(rules).flatMap(([permission, value]) => (typeof value === 'string'
  ? [{ permission, pattern: '*', action: value }]
  : Object.entries((value ?? {}) as Record<string, string | null>).flatMap(([pattern, action]) => (action === null ? [] : [{ permission, pattern, action }]))));
const decides = (config: Config, agent: string, permission: string, pattern = 'npm test') =>
  [{ permission: '*', pattern: '*', action: 'allow' }, ...listed(config.permission), ...listed(config.agent?.[agent]?.permission)]
    .findLast((rule) => matches(permission, rule.permission) && matches(pattern, rule.pattern))!.action;

const ASK = { edit: 'ask', bash: 'ask' };
const ruled = (config: Config, rules: Rules = ASK): Config => { askFirst(config, rules); return config; };

describe('an edit and a command are asked about', () => {
  it.each<[string, Config]>([
    ['no rule at all', {}],
    ['allowed by the configuration', { permission: { edit: 'allow', bash: 'allow' } }],
    ['a `*` written last (2)', { permission: { edit: 'ask', bash: 'ask', '*': 'allow' } }],
    ['the overlay laid before it (2)', { permission: { edit: 'ask', '*': 'allow', bash: 'ask' } }],
    ['a key that is a pattern (2)', { permission: { 'ed*': 'allow', '?ash': 'allow' } }],
    ['one command let through (2)', { permission: { bash: { '*': 'ask', 'npm *': 'allow' }, edit: { 'npm*': 'allow' } } }],
    ["the agent's own rules (1)", { agent: { build: { permission: { edit: 'allow', bash: { '*': 'allow' } } } } }],
    ["the agent's own `*` (1, 2)", { permission: { '*': 'allow' }, agent: { build: { permission: { read: 'allow', '*': 'allow' } } } }],
    ["one command of the agent's (1, 2)", { agent: { build: { permission: { bash: { 'npm *': 'allow' } } } } }],
  ])('%s', (_what, config) => {
    ruled(config);
    for (const agent of ['build', 'general', 'an-agent-of-the-project']) {
      expect(decides(config, agent, 'edit'), `${agent} edit`).toBe('ask');
      expect(decides(config, agent, 'bash'), `${agent} bash`).toBe('ask');
    }
  });

  it('an agent the project adds, each one of them (1)', () => {
    const config = ruled({ agent: { helper: { permission: { '*': 'allow' } }, other: { mode: 'subagent', permission: { edit: 'allow' } } } });
    expect(decides(config, 'helper', 'bash')).toBe('ask');
    expect(decides(config, 'other', 'edit')).toBe('ask');
  });
});

describe('what the user refused stays refused (3)', () => {
  it('for every agent, whole or one command', () => {
    const config = ruled({ permission: { edit: 'deny', bash: { '*': 'allow', 'rm *': 'deny' } } });
    expect(decides(config, 'build', 'edit')).toBe('deny');
    expect(decides(config, 'build', 'bash', 'rm -r build')).toBe('deny');
    expect(decides(config, 'build', 'bash')).toBe('ask');
  });

  it("in the order it was written: a `*` refused, then a command let through is asked about", () => {
    const config = ruled({ permission: { bash: { '*': 'deny', 'npm *': 'allow' } } });
    expect(decides(config, 'build', 'bash')).toBe('ask');
    expect(decides(config, 'build', 'bash', 'curl x')).toBe('deny');
  });

  it('a read-only agent writes nothing and runs nothing', () => {
    const config = ruled({ agent: { reviewer: { permission: { '*': 'deny', read: 'allow' } } } });
    expect(decides(config, 'reviewer', 'edit')).toBe('deny');
    expect(decides(config, 'reviewer', 'bash')).toBe('deny');
    expect(decides(config, 'reviewer', 'read')).toBe('allow');
  });
});

describe("a rule's name is read as Kilo reads it (8)", () => {
  /** What an orchestrator is refused, and what a worker is asked about. */
  const LEAD = { edit: 'deny', bash: 'ask', task: 'deny' };
  const on = (platform: string, run: () => void) => {
    const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...real, value: platform });
    try { run(); } finally { Object.defineProperty(process, 'platform', real); }
  };

  it.each(['edit *', 'bash *', 'task *', '* *', 'ed* *'])("`%s` of an agent's, for a worker and for an orchestrator", (name) => {
    for (const value of ['allow', { '*': 'allow' }, { 'npm *': 'allow' }]) {
      const open = (): Config => ({ agent: { code: { permission: { [name]: value } } } });
      for (const permission of ['edit', 'bash']) expect(decides(ruled(open()), 'code', permission), `worker ${permission}`).toBe('ask');
      const lead = ruled(open(), LEAD);
      expect([decides(lead, 'code', 'edit'), decides(lead, 'code', 'bash'), decides(lead, 'code', 'task')]).toEqual(['deny', 'ask', 'deny']);
    }
  });

  it('what is refused by such a name stays refused, in the configuration and in an agent', () => {
    const config = ruled({ permission: { 'bash *': 'deny' }, agent: { reviewer: { permission: { 'edit *': 'deny', 'bash *': { '*': 'allow', 'rm *': 'deny' } } } } });
    expect(decides(config, 'build', 'bash')).toBe('deny');
    expect(decides(config, 'reviewer', 'edit')).toBe('deny');
    expect(decides(config, 'reviewer', 'bash', 'rm -r build')).toBe('deny');
    expect(decides(config, 'reviewer', 'bash')).toBe('ask');
  });

  it('a name it does not read as this one leaves the agent as it was', () => {
    const own = { 'bash x*': 'allow', 'bash\\*': 'allow', 'my bash *': 'allow' };
    expect(ruled({ permission: { bash: 'deny' }, agent: { code: { permission: { ...own } } } }).agent!.code.permission).toEqual(own);
  });

  it('capitals are the same letters on Windows alone', () => {
    for (const [platform, expected] of [['win32', 'ask'], ['darwin', 'deny'], ['linux', 'deny']]) {
      on(platform, () => {
        const config = ruled({ permission: { bash: 'deny' }, agent: { code: { permission: { BASH: 'allow' } } } });
        expect(decides(config, 'code', 'bash'), platform).toBe(expected);
      });
    }
  });

  it('a value of null says nothing: a read-only agent stays one', () => {
    const config = ruled({
      permission: { bash: 'deny' },
      agent: { reviewer: { permission: { '*': 'deny', edit: null, bash: { '*': null } } }, code: { permission: { bash: null } } },
    });
    expect(decides(config, 'reviewer', 'edit')).toBe('deny');
    expect(decides(config, 'reviewer', 'bash')).toBe('deny');
    expect(decides(config, 'code', 'bash')).toBe('deny');
  });
});

describe('nothing else changes (4, 6)', () => {
  it('the other permissions are decided as before', () => {
    const before: Config = { permission: { webfetch: 'deny', '*': 'allow' }, agent: { build: { permission: { read: { '*.env': 'deny' }, '*': 'ask' } } } };
    const after = ruled(structuredClone(before));
    for (const agent of ['build', 'general']) {
      for (const permission of ['read', 'webfetch', 'glob', 'some_mcp_tool']) {
        expect(decides(after, agent, permission, '.env'), `${agent} ${permission}`).toBe(decides(before, agent, permission, '.env'));
      }
    }
  });

  it('an agent that says nothing of them keeps its own rules', () => {
    const own = { model: 'a/b', permission: { webfetch: 'deny' } };
    expect(ruled({ agent: { build: structuredClone(own), bare: { model: 'a/b' } } }).agent).toEqual({ build: own, bare: { model: 'a/b' } });
  });

  it('a configuration it cannot read is left as it is, and nothing throws', () => {
    for (const config of [undefined, null, 'x', 3]) expect(() => askFirst(config, ASK)).not.toThrow();
    const odd = { permission: 'allow', agent: { a: null, b: { permission: 'allow' }, c: 'x' } } as unknown as Config;
    expect(() => askFirst(odd, ASK)).not.toThrow();
    expect(decides(odd, 'b', 'edit')).toBe('ask');
    expect(decides(odd, 'a', 'bash')).toBe('ask');
  });
});

describe("Kilo's plugin", () => {
  const kilo = (permission: string | undefined, env: Record<string, string> = { CLAUDE_AGENT_ID: 'a', CLAUDE_MGR_API_TOKEN: 't' }) =>
    createTarsKilo({ client: {}, env: { ...env, ...(permission === undefined ? {} : { KILO_PERMISSION: permission }) }, send: async () => null, pid: 1 }) as
      { config?: (config: Config) => Promise<void> };

  it("lays the rules of its terminal last: asked of a worker, refused to an orchestrator (1, 5)", async () => {
    const open = (): Config => ({ agent: { code: { permission: { '*': 'allow', task: 'allow' } } } });
    const worker = open();
    await kilo(JSON.stringify({ ...ASK, board_post: 'deny', external_directory: { '/x/*': 'allow' } })).config!(worker);
    expect(decides(worker, 'code', 'edit')).toBe('ask');
    expect(decides(worker, 'code', 'board_post')).toBe('deny');
    expect(decides(worker, 'code', 'task')).toBe('allow');

    const lead = open();
    await kilo(JSON.stringify({ edit: 'deny', bash: 'ask', task: 'deny' })).config!(lead);
    expect(decides(lead, 'code', 'edit')).toBe('deny');
    expect(decides(lead, 'code', 'task')).toBe('deny');
    expect(decides(lead, 'code', 'bash')).toBe('ask');
  });

  it("leaves the configuration alone with no rules to read, or outside Tars (6, 7)", async () => {
    for (const permission of [undefined, 'not json', '[]', 'null']) {
      const config: Config = { permission: { edit: 'allow' } };
      await kilo(permission).config!(config);
      expect(config, String(permission)).toEqual({ permission: { edit: 'allow' } });
    }
    expect(kilo(JSON.stringify(ASK), {})).toEqual({});
  });
});
