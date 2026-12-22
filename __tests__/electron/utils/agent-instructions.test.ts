import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * What Tars hands every agent it runs, in every project.
 *
 * ~/.tars/CLAUDE.md is mounted into every agent through --add-dir, whatever
 * project it is working in. It used to be a copy of whatever CLAUDE.md sat
 * next to the application, which packaged is nothing, and run from a clone is
 * Tars's own development rules: draw the frame in design/tars-redesign.pen
 * before writing TSX, never touch electron/, open the pull request against
 * usetars/tars, run npm run e2e:guard. Two hundred and fifty lines of one
 * project's rules, delivered to agents working on someone else's.
 *
 * Since BAC-1071 the text is ~/.tars/AGENTS.md, and ~/.tars/CLAUDE.md a link to it. How that fails, written before
 * the code (2026-12-22; Claude Code 2.1.354 measured in an --add-dir folder: AGENTS.md alone is never read, a
 * CLAUDE.md whose line is @AGENTS.md is dropped with -p and stops an agent on a question, a link is read once):
 * L1. AGENTS.md does not hold the text, or CLAUDE.md is not a link to it: a CLI that reads one of them loses the rules.
 * L2. The upgrade from 2.1.1, whose CLAUDE.md is a file, goes through a moment with no CLAUDE.md, an empty one, or a
 *     link to an AGENTS.md not written yet: an agent started then has no rules.
 * L3. Where a link is refused (Windows, EPERM without its privilege), CLAUDE.md is missing, or keeps an older
 *     version's text at the next start.
 * L4. CLAUDE.md or AGENTS.md is already a link, to another file or to nothing: the text is written through it.
 * L5. A bundle without the resource leaves one of the two files behind, or a link to nothing.
 * L6. The second start, on the first one's files, breaks the link or the text.
 * From QA's measure and the Audit of #1015, written before their code:
 * L7. A ~/.tars/AGENTS.md the user had before Tars wrote one (2.1.1 never touched that name) is written over, or taken
 *     away by a bundle without the resource. It is kept beside, under a name of its own (AGENTS.before-tars-<date>.md),
 *     once: never a text of Tars's own, a link or a copy, and never over one kept before. If it cannot be kept, it is
 *     left as it is, and CLAUDE.md still holds the rules.
 * L8. The link is made and its rename fails: CLAUDE.md.tmp is left behind.
 *
 * So the assertions are about what actually lands in the destination file when
 * a CLAUDE.md is sitting exactly where the old code looked for it.
 */

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-agent-instr-'));
const dataDir = path.join(home, '.tars');

/**
 * app.getAppPath() run from a clone IS the repository, which is Nexarion434's case
 * and the whole bug: the repository's own CLAUDE.md really is sitting exactly
 * where the old code looked. Pointed at the real one rather than a stand-in,
 * so the assertions are against the document that actually leaked.
 */
let appPath = process.cwd();
/** The repository's own rules, in whichever of the two files holds them. */
const REPO_CLAUDE_MD = ['AGENTS.md', 'CLAUDE.md'].map(f => path.join(process.cwd(), f)).find(f => fs.existsSync(f))!;

vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../electron/constants')>();
  return { ...actual, DATA_DIR: dataDir, dataPath: (f: string) => path.join(dataDir, f) };
});

vi.mock('electron', () => ({
  app: { getPath: () => home, getAppPath: () => appPath },
  Notification: class { on() {} show() {} },
  shell: { openExternal: vi.fn() },
}));

let utils: typeof import('../../../electron/utils');

const dest = () => path.join(dataDir, 'CLAUDE.md');

beforeEach(async () => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  appPath = process.cwd();
  vi.resetModules();
  utils = await import('../../../electron/utils');
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the instructions Tars publishes for its agents', () => {
  it('come from the bundled resource, which ships with the app', () => {
    const source = utils.getAgentInstructionsPath();

    expect(fs.existsSync(source), `missing: ${source}`).toBe(true);
    // Under electron/resources, which build.files ships and asarUnpack
    // unpacks. A file anywhere else would not reach a packaged install.
    expect(source).toContain(path.join('electron', 'resources'));
  });

  it('are written where every agent mounts them', () => {
    utils.ensureAgentInstructions();

    expect(fs.existsSync(dest())).toBe(true);
    const written = fs.readFileSync(dest(), 'utf-8');
    expect(written).toBe(fs.readFileSync(utils.getAgentInstructionsPath(), 'utf-8'));
    expect(written).toContain('Autonomy');
  });

  it('are not the repository rules, though its CLAUDE.md is sitting right there', () => {
    // The precondition of the bug, asserted rather than assumed: running from
    // a clone, the file the old code read really is where it looked.
    expect(fs.existsSync(REPO_CLAUDE_MD)).toBe(true);
    const repoRules = fs.readFileSync(REPO_CLAUDE_MD, 'utf-8');

    utils.ensureAgentInstructions();

    const written = fs.readFileSync(dest(), 'utf-8');
    expect(written).not.toBe(repoRules);

    // The repository's file quotes the generic instructions as well as its
    // own rules, so a shared line is not a leak. Everything else in it is:
    // check line by line that none of it arrived by any route.
    const shipped = new Set(
      fs.readFileSync(utils.getAgentInstructionsPath(), 'utf-8').split('\n').map(l => l.trim()),
    );
    const repoOnly = repoRules
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 30 && !shipped.has(l));

    expect(repoOnly.length, 'nothing repository-specific to check').toBeGreaterThan(50);
    for (const line of repoOnly) {
      expect(written, `leaked: ${line.slice(0, 70)}`).not.toContain(line);
    }
  });

  it('carry nothing that only makes sense inside the Tars repository', () => {
    utils.ensureAgentInstructions();
    const written = fs.readFileSync(dest(), 'utf-8');

    // Paths, commands and rules that exist in one repository and nowhere else.
    // An agent on someone's Figma project must not be told any of them.
    for (const marker of [
      'tars-redesign.pen',
      'electron/core/pty-manager.ts',
      'usetars/tars',
      'lint:design',
      'e2e:guard',
      'mcp-orchestrator',
      'DOROTHY_API_PORT',
      'Frontend Agent',
      'Backend Agent',
    ]) {
      expect(written, `leaked: ${marker}`).not.toContain(marker);
    }
  });

  it('repair a file that already holds the wrong document', () => {
    // Nexarion434's machine: the leak is already on disk from an earlier launch.
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(dest(), fs.readFileSync(REPO_CLAUDE_MD, 'utf-8'));

    utils.ensureAgentInstructions();

    expect(fs.readFileSync(dest(), 'utf-8')).not.toContain('usetars/tars');
  });

  it('tell the agent that its own project comes first', () => {
    utils.ensureAgentInstructions();

    // The document is about how to work, not about a codebase. Saying so is
    // what stops it being read as rules that override the real project's.
    expect(fs.readFileSync(dest(), 'utf-8')).toMatch(/take precedence/i);
  });

  it('tell every agent where its files go (the maintainer, 2026-12-08)', () => {
    // How this fails, written before the section: no agent is told where its files go, so it keeps a
    // report nobody can find in the app, files run output as documents, keeps work under ~/Documents
    // (which iCloud evicts) or in a temporary folder a reboot wipes, and never sorts what a task left.
    utils.ensureAgentInstructions();
    const written = fs.readFileSync(dest(), 'utf-8');

    // One section under its own heading, read up to the next one.
    const start = written.indexOf('\n## Where your files go\n');
    expect(start, 'no "## Where your files go" section').toBeGreaterThan(-1);
    const rest = written.slice(start + 1);
    const next = rest.indexOf('\n## ');
    // The file is wrapped at about 100 columns: a phrase may break across lines.
    const section = (next === -1 ? rest : rest.slice(0, next)).replace(/\s+/g, ' ');

    // What a person reads: the Tars Vault, one top folder named after the project, subfolders by kind,
    // chosen documents only.
    expect(section).toContain('Tars Vault');
    expect(section).toMatch(/one top folder named after the project/i);
    expect(section).toMatch(/subfolders by kind/i);
    expect(section).toMatch(/never a wholesale import/i);
    for (const notADocument of ['run artefacts', 'logs', 'test snapshots']) expect(section).toContain(notADocument);
    // Working files: the project's own folder, which Tars keeps under ~/.tars/project-files/.
    expect(section).toContain('~/.tars/project-files/');
    // Never under ~/Documents, nor in a temporary folder.
    expect(section).toMatch(/never[^.]*~\/Documents/i);
    expect(section).toMatch(/temporary folder/i);
    // And each task sorts its own files when it ends.
    expect(section).toMatch(/each task sorts its own files when it ends/i);
    // U+2013 and U+2014, built from their code points so that no tool decodes them into the source.
    expect(section).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`));
  });

  it('tell an orchestrator to ask a page\'s questions in the turn it opens the page (the maintainer, 2026-12-08)', () => {
    // How this fails, written before the line: an orchestrator opens a document, a board or a review page
    // for the user and asks nothing with it, or only to be told when the user has looked, so the user must
    // find what is asked of them in the page, in every project.
    utils.ensureAgentInstructions();
    const flat = fs.readFileSync(dest(), 'utf-8').replace(/\s+/g, ' ');

    const line = flat.match(/When an orchestrator opens a document, a board or a review page for the user[^.]*\./)?.[0] ?? '';
    expect(line, 'no line on the pages an orchestrator opens for the user').not.toBe('');
    expect(line).toMatch(/asks the questions that page is for in the same turn/);
    expect(line).toMatch(/each naming the section or the code to look at/);
    expect(line).toMatch(/never[^.]*"tell me when you have looked"/);
  });

  it('do not stop the app starting when the resource is not there', async () => {
    // A broken install: the bundle has no resources directory at all. This
    // runs at startup, so it has to warn and carry on, never throw.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-empty-'));
    appPath = empty;
    vi.resetModules();
    const broken = await import('../../../electron/utils');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => broken.ensureAgentInstructions()).not.toThrow();

    // And it says so rather than writing something invented in its place.
    expect(warn).toHaveBeenCalled();
    expect(fs.existsSync(dest())).toBe(false);
    warn.mockRestore();
    fs.rmSync(empty, { recursive: true, force: true });
  });
});

describe('AGENTS.md holds the text, and CLAUDE.md leads to it (BAC-1071)', () => {
  const agentsMd = () => path.join(dataDir, 'AGENTS.md');
  const shipped = () => fs.readFileSync(utils.getAgentInstructionsPath(), 'utf-8');
  const posix = process.platform !== 'win32';

  it.skipIf(!posix)('L1, L6. a fresh install: AGENTS.md is the text, CLAUDE.md a link to it, the second start too', () => {
    for (const start of ['first', 'second']) {
      utils.ensureAgentInstructions();
      expect(fs.lstatSync(agentsMd()).isFile(), start).toBe(true);
      expect(fs.readFileSync(agentsMd(), 'utf-8'), start).toBe(shipped());
      expect(fs.readlinkSync(dest()), start).toBe('AGENTS.md');
      expect(fs.readFileSync(dest(), 'utf-8'), start).toBe(shipped());
      expect(fs.readdirSync(dataDir).sort(), start).toEqual(['AGENTS.md', 'CLAUDE.md']);
    }
  });

  it.skipIf(!posix)('L2. an upgrade from 2.1.1 never has a moment without the rules', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(dest(), 'the rules of 2.1.1');
    let asked = 0;
    utils.publishInstructions(dataDir, 'the rules of 2.1.2', (target, at) => {
      asked++;
      // When the link is made, its target is whole, and CLAUDE.md is still what it was: the link takes its place at once.
      expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('the rules of 2.1.2');
      expect(fs.readFileSync(dest(), 'utf-8')).toBe('the rules of 2.1.1');
      expect(path.resolve(at)).not.toBe(dest());
      fs.symlinkSync(target, at);
      expect(fs.readFileSync(dest(), 'utf-8')).toBe('the rules of 2.1.1');
    });
    expect(asked).toBe(1);
    expect(fs.readlinkSync(dest())).toBe('AGENTS.md');
    expect(fs.readFileSync(dest(), 'utf-8')).toBe('the rules of 2.1.2');
  });

  it('L3. where a link is refused, CLAUDE.md is a copy written at the same moment, at every start', () => {
    const refused = () => { throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' }); };
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(dest(), 'the rules of 2.1.1');
    for (const text of ['the rules of 2.1.2', 'the rules of 2.1.3']) {
      utils.publishInstructions(dataDir, text, refused);
      expect(fs.lstatSync(dest()).isFile(), text).toBe(true);
      expect(fs.readFileSync(dest(), 'utf-8')).toBe(text);
      expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe(text);
      expect(fs.readdirSync(dataDir).sort(), text).toEqual(['AGENTS.md', 'CLAUDE.md']);
    }
  });

  it.skipIf(!posix)('L4. a link already at either name is replaced, never written through', () => {
    const mine = path.join(home, 'mine.md');
    for (const [name, to] of [['CLAUDE.md', mine], ['CLAUDE.md', 'gone.md'], ['AGENTS.md', mine], ['AGENTS.md', 'CLAUDE.md']]) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(mine, 'mine');
      fs.symlinkSync(to, path.join(dataDir, name));
      utils.ensureAgentInstructions();
      const what = `${name} -> ${to}`;
      expect(fs.readFileSync(mine, 'utf-8'), what).toBe('mine');
      expect(fs.existsSync(path.join(dataDir, 'gone.md')), what).toBe(false);
      expect(fs.lstatSync(agentsMd()).isFile(), what).toBe(true);
      expect(fs.readlinkSync(dest()), what).toBe('AGENTS.md');
      expect(fs.readFileSync(dest(), 'utf-8'), what).toBe(shipped());
    }
  });

  /** What was kept beside Tars's own, by its text. */
  const keptTexts = () => fs.readdirSync(dataDir).filter(f => /^AGENTS\.before-tars-[\w-]+\.md$/.test(f)).map(f => fs.readFileSync(path.join(dataDir, f), 'utf-8')).sort();

  it('L7. an AGENTS.md the user had is kept beside Tars\'s, once, and nothing of Tars\'s own ever is', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(dest(), 'the rules of 2.1.1');
    fs.writeFileSync(agentsMd(), 'mine');
    for (const start of ['first', 'second']) {
      utils.ensureAgentInstructions();
      expect(keptTexts(), start).toEqual(['mine']);
      expect(fs.readFileSync(agentsMd(), 'utf-8'), start).toBe(shipped());
      expect(fs.readFileSync(dest(), 'utf-8'), start).toBe(shipped());
    }
    // Another one, later, never takes the first one's place.
    fs.rmSync(dest());
    fs.writeFileSync(agentsMd(), 'another');
    utils.ensureAgentInstructions();
    expect(keptTexts()).toEqual(['another', 'mine']);
    // Tars's own: its two copies of an older version, where no link can be made, and a first start cut between the two.
    for (const [claude, agents] of [['the rules of 2.1.2', 'the rules of 2.1.2'], ['the rules of 2.1.1', shipped()]]) {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(dest(), claude);
      fs.writeFileSync(agentsMd(), agents);
      utils.ensureAgentInstructions();
      expect(keptTexts(), claude).toEqual([]);
    }
  });

  it('L7. a bundle without the resource keeps the user\'s too', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-empty-'));
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(agentsMd(), 'mine');
    appPath = empty;
    vi.resetModules();
    const broken = await import('../../../electron/utils');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    broken.ensureAgentInstructions();
    warn.mockRestore();
    expect(keptTexts()).toEqual(['mine']);
    expect(fs.existsSync(agentsMd())).toBe(false);
    fs.rmSync(empty, { recursive: true, force: true });
  });

  it('L7. one that cannot be kept is left as it is, and the agents still get the rules', () => {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(agentsMd(), 'mine');
    const refused = () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); };
    utils.publishInstructions(dataDir, 'the rules', undefined, refused);
    expect(fs.readFileSync(agentsMd(), 'utf-8')).toBe('mine');
    expect(fs.readFileSync(dest(), 'utf-8')).toBe('the rules');
    expect(fs.readdirSync(dataDir).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it.skipIf(!posix)('L8. a link that cannot take the name is not left behind', () => {
    // A folder in CLAUDE.md's place: no rename over it, and no copy either.
    fs.mkdirSync(path.join(dest(), 'in the way'), { recursive: true });
    expect(() => utils.publishInstructions(dataDir, 'the rules')).toThrow();
    expect(fs.readdirSync(dataDir).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it('L5. a bundle without the resource takes both away, a link to nothing included', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-empty-'));
    utils.ensureAgentInstructions();
    appPath = empty;
    vi.resetModules();
    const broken = await import('../../../electron/utils');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    broken.ensureAgentInstructions();
    expect(fs.readdirSync(dataDir)).toEqual([]);
    if (posix) {
      fs.symlinkSync('AGENTS.md', dest());
      broken.ensureAgentInstructions();
      expect(fs.readdirSync(dataDir)).toEqual([]);
    }
    warn.mockRestore();
    fs.rmSync(empty, { recursive: true, force: true });
  });
});

describe('a machine that already has the wrong document', () => {
  /** Nexarion434's install: the repository's rules are on disk from an earlier run. */
  function pollute(): string[] {
    fs.mkdirSync(dataDir, { recursive: true });
    const repoRules = fs.readFileSync(REPO_CLAUDE_MD, 'utf-8');
    fs.writeFileSync(dest(), repoRules);
    const markers = [
      'tars-redesign.pen',
      'electron/core/pty-manager.ts',
      'usetars/tars',
      'lint:design',
      'e2e:guard',
      'DOROTHY_API_PORT',
      'Frontend Agent',
      'Backend Agent',
    ];
    // The precondition, asserted: this really is the polluted file.
    for (const m of markers) expect(repoRules, `not actually polluted: ${m}`).toContain(m);
    return markers;
  }

  it('is cleaned up by a launch that can read the resource', () => {
    const markers = pollute();

    utils.ensureAgentInstructions();

    const written = fs.readFileSync(dest(), 'utf-8');
    for (const m of markers) expect(written, `survived: ${m}`).not.toContain(m);
  });

  it('is cleaned up by a launch that cannot, because no rules beat another project\'s', async () => {
    const markers = pollute();

    // Same machine, broken bundle. Returning early here left the pollution in
    // place on exactly the installs this exists to repair.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-empty-'));
    appPath = empty;
    vi.resetModules();
    const broken = await import('../../../electron/utils');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(() => broken.ensureAgentInstructions()).not.toThrow();

    expect(fs.existsSync(dest()), 'the stale file survived').toBe(false);
    // Belt and braces: nothing of it anywhere, not even partially rewritten.
    if (fs.existsSync(dest())) {
      const left = fs.readFileSync(dest(), 'utf-8');
      for (const m of markers) expect(left, `survived: ${m}`).not.toContain(m);
    }
    warn.mockRestore();
    fs.rmSync(empty, { recursive: true, force: true });
  });

  it('is left alone only when there was never anything to clean', async () => {
    // Nothing on disk and no resource: it must not invent a file, and must
    // not blow up trying to remove one that is not there.
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-empty-'));
    appPath = empty;
    vi.resetModules();
    const broken = await import('../../../electron/utils');

    expect(() => broken.ensureAgentInstructions()).not.toThrow();

    expect(fs.existsSync(dest())).toBe(false);
    fs.rmSync(empty, { recursive: true, force: true });
  });
});
