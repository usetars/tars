import { describe, it, expect, afterAll, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setupOffer, writeCi, claudeMdSaid, instructionsFileFor, writeClaudeMd, teamOf, acceptedProject, claudeMdTeam } from '../../../electron/services/project-setup';
import { plannedTeam } from '../../../electron/services/team-deploy';
import { gitInit } from '../../../electron/services/project-git';

/**
 * What Tars offers a project so that the owner's workflow runs there with nothing set up by hand (2.0.7, W3, W5 and W7
 * of the fresh-install report): a CI workflow for a GitHub project, a short CLAUDE.md naming its checks and its
 * team's areas, and one permission level for its whole team. Offered to the owner in the window, written only on
 * their yes (IPC only: no agent reaches these), never over what the project already has. On real folders.
 *
 * How it fails, written before the code (2026-11-10):
 * C1. A folder that is not a git repository, or whose origin is not on GitHub, is offered a GitHub workflow: no
 *     offer, and why.
 * C2. A project that has a workflow already (.github/workflows/*.yml) is offered another.
 * C3. A Node project's workflow runs what the project does not have: only the scripts its package.json has
 *     (typecheck, lint, test, build), `tsc --noEmit` when it has a tsconfig.json and no typecheck script; the
 *     package manager its lock file names; the Node its .nvmrc or engines names, else 22.
 * C4. Python, Go and Rust get the steps of their own tools; a stack Tars does not know gets no offer, and why.
 * C5. The workflow runs on other events than a pull request to the default branch and a push to it.
 * C6. Writing it changes the user's checkout, overwrites a file, or pushes: it is committed on a branch of its own
 *     (chore/ci), in a worktree, and nothing is pushed.
 * K1. A project with a CLAUDE.md is offered or written another.
 * K2. The CLAUDE.md offered does not name the project's checks and its team's areas, or runs past 40 lines.
 * T1. The whole team's permission level reaches an agent of another project, or a chat's runner (whose settings are
 *     its orchestrator's).
 *
 * From the Audit's FIX FIRST on #586 (written before the fixes, 2026-11-10):
 * F1. (M1) Writing the CI prunes an agent's own worktree (the prune before a new worktree, with no agent's folder
 *     protected), and says nothing of what it removed.
 * F2. (L1) The offered workflow is red on its first run: setup-node caching with no lock file to key it, pnpm's setup
 *     with no version when package.json names no packageManager, pytest run without being installed.
 * F3. (L2) Any absolute path is taken: a CLAUDE.md written into the home folder, a commit made in any repository. Only
 *     a project Tars knows, never the home folder nor a root.
 * F4. (L3) A failure once the worktree is made (a file named .github, a commit refused) leaves chore/ci and its
 *     worktree behind, and the next yes answers "exists"; or git with an email and no name refuses the commit.
 *
 * From the Audit's NO-MERGE on #888 (2.1.0's first run, reports/audit-888.md), written before the fix:
 * P1. "See it" shows a CLAUDE.md built from the agents the project has, none at a first run, while the deploy writes
 *     one built from the team it deploys: the user approves one file and gets another. The offer takes the team to
 *     deploy (claudeMdTeam, the same function the deploy's step uses), and names it as it will be named.
 * P2. The bytes shown are not the bytes written: on a plain folder the offer is read before the repository exists, the
 *     write after the deploy made it. What the offer shows is what the deploy writes, byte for byte.
 * AGENTS.md (BAC-1071, written before the code, 2026-12-22). Claude Code reads a project's AGENTS.md only when nothing
 * named CLAUDE.md or CLAUDE.local.md is beside it (measured on 2.1.354):
 * A1. A project that has an AGENTS.md reads as having none: Tars offers and writes a CLAUDE.md, and Claude Code stops
 *     reading the AGENTS.md, every rule in it lost.
 * A2. A project that has only a CLAUDE.md (or .claude/CLAUDE.md, .claude/AGENTS.md, CLAUDE.local.md) is offered an
 *     AGENTS.md beside it, which Claude Code would never read; or its file is changed.
 * A3. A project with neither is offered a CLAUDE.md, which Codex and Qwen Code do not read, or two files.
 * A4. A CLAUDE.md that is a link to nothing reads as absent, and the yes fails with a raw EEXIST or writes beside it.
 * A5. The refusal, or the file said to be there, names another file than the project's own.
 * A6. The installed Claude Code is older than 2.1.281 (2.1.276 reads no AGENTS.md, measured; 2.1.277 to 2.1.280 read none
 *     in some sessions, on Bedrock or with telemetry off, its documentation says):
 *     the project is offered a file its agents never read. It is offered a CLAUDE.md, as before; and an AGENTS.md
 *     where the version is that one, a newer one, or not known.
 * A7. The file offered, the file written and the sentence said of it do not name the same file.
 * From the Audit of #1015, written before their code:
 * A8. A project whose rules are in an AGENTS.override.md alone reads as having none: Tars offers and writes an
 *     AGENTS.md, which Codex, reading the override first, never opens.
 * A9. A Claude Code older than 2.1.281, and the project has an AGENTS.md alone: Tars says the project has its file, and
 *     that Claude reads none of it. It is offered a CLAUDE.md of one line that imports it, never a second set of rules;
 *     with a CLAUDE.md there too, the file named is the one that Claude reads.
 * From the trial of 2.1.2 (2026-12-24, written before the fix):
 * L1. A Claude Code older than 2.1.281, and the project has an AGENTS.md alone: the one-line CLAUDE.md Tars offers
 *     and writes (`@AGENTS.md`) imports a file outside the folder of an agent working in a worktree or a subfolder
 *     of the project, and Claude Code stops at its start on "Allow external CLAUDE.md file imports?". Nothing Tars
 *     writes for a project may hold an import that leaves such an agent's folder.
 * L2. With no one-line import, the person is told plainly that this Claude Code reads none of the AGENTS.md, and
 *     that updating Claude Code is enough.
 *
 * P3. The team changed after "See it" keeps the old preview: a different team gives a different content (the window
 *     asks again after "Edit the team").
 */

vi.setConfig({ testTimeout: 60_000 });
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-project-setup-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const git = (cwd: string, ...args: string[]) => {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  } catch (err) {
    const e = err as { stderr?: unknown; stdout?: unknown };
    throw new Error(`git ${args.join(' ')}: ${[e.stderr, e.stdout].map(s => String(s ?? '').trim()).filter(Boolean).join(' / ') || (err as Error).message}`);
  }
};

let n = 0;
/** A git project with files, an origin URL (never fetched) and one commit on main. */
function project(files: Record<string, string>, origin: string | null = 'git@github.com:someone/shop.git'): string {
  const dir = path.join(root, `p${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [f, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), body);
  }
  fs.writeFileSync(path.join(dir, 'README.md'), 'shop\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  return dir;
}

const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}) => JSON.stringify({ name: 'shop', scripts, ...extra });
const noTeam: Parameters<typeof setupOffer>[1] = [];

describe('the CI offer', () => {
  it('C1. offers nothing to a folder that is not a repository, or whose origin is not on GitHub, and says why', async () => {
    const plain = path.join(root, `plain${++n}`);
    fs.mkdirSync(plain);
    fs.writeFileSync(path.join(plain, 'package.json'), pkg({ test: 'vitest' }));
    expect((await setupOffer(plain, noTeam)).ci).toMatchObject({ state: 'not_a_repository' });
    expect((await setupOffer(project({ 'package.json': pkg({ test: 'vitest' }) }, 'https://gitlab.com/s/shop.git'), noTeam)).ci).toMatchObject({ state: 'not_github' });
    expect((await setupOffer(project({ 'package.json': pkg({ test: 'vitest' }) }, null), noTeam)).ci).toMatchObject({ state: 'no_remote' });
  });

  it('C2. offers nothing to a project that has a workflow', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest' }), '.github/workflows/test.yml': 'on: push\n' });
    expect((await setupOffer(dir, noTeam)).ci).toMatchObject({ state: 'present', path: path.join(dir, '.github', 'workflows', 'test.yml') });
  });

  it('C3. runs only what a Node project has, with its package manager and its Node', async () => {
    const dir = project({ 'package.json': pkg({ lint: 'eslint .', test: 'vitest run' }, { engines: { node: '>=20' } }), 'pnpm-lock.yaml': '', 'tsconfig.json': '{}', '.nvmrc': '22.12\n' });
    const ci = (await setupOffer(dir, noTeam)).ci as { state: string; content: string; checks: string[] };
    expect(ci.state).toBe('offer');
    expect(ci.checks).toEqual(['pnpm install --frozen-lockfile', 'pnpm exec tsc --noEmit', 'pnpm run lint', 'pnpm run test']);
    expect(ci.content).toContain("node-version: '22.12'");
    expect(ci.content).not.toContain('run build');
    const npmDir = project({ 'package.json': pkg({ typecheck: 'tsc -b', build: 'next build' }), 'package-lock.json': '{}' });
    const npmCi = (await setupOffer(npmDir, noTeam)).ci as { checks: string[]; content: string };
    expect(npmCi.checks).toEqual(['npm ci', 'npm run typecheck', 'npm run build']);
    expect(npmCi.content).toContain("node-version: '22'");
  });

  it('C4. gives Python, Go and Rust their own tools, and an unknown stack nothing', async () => {
    const py = (await setupOffer(project({ 'pyproject.toml': '[project]\nname = "shop"\n[tool.pytest.ini_options]\n', 'tests/test_a.py': '' }), noTeam)).ci as { checks: string[] };
    expect(py.checks).toEqual(['pip install -e . pytest', 'pytest']);
    expect(((await setupOffer(project({ 'go.mod': 'module shop\n' }), noTeam)).ci as { checks: string[] }).checks).toEqual(['go build ./...', 'go vet ./...', 'go test ./...']);
    expect(((await setupOffer(project({ 'Cargo.toml': '[package]\nname = "shop"\n' }), noTeam)).ci as { checks: string[] }).checks).toEqual(['cargo build --locked', 'cargo test --locked']);
    expect((await setupOffer(project({ 'main.c': 'int main(){}' }), noTeam)).ci).toMatchObject({ state: 'unknown_stack' });
  });

  it('C5. runs on a pull request to the default branch and a push to it, and nothing else', async () => {
    const ci = (await setupOffer(project({ 'package.json': pkg({ test: 'vitest run' }) }), noTeam)).ci as { content: string };
    expect(ci.content).toMatch(/^on:\n {2}pull_request:\n {4}branches: \[main\]\n {2}push:\n {4}branches: \[main\]\n/m);
    expect(ci.content).not.toMatch(/schedule|workflow_dispatch|pull_request_target/);
  });

  it('C6. is committed on chore/ci in a worktree, the user\'s checkout untouched and nothing pushed', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }) });
    const before = git(dir, 'status', '--porcelain');
    const written = await writeCi(dir, { freeBytes: async () => 500 * 1024 ** 3, protectedPaths: [] });
    expect(written).toMatchObject({ branch: 'chore/ci' });
    expect(git(dir, 'status', '--porcelain')).toBe(before);
    expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(dir, 'show', 'chore/ci:.github/workflows/ci.yml')).toContain('run: npm run test');
    expect(git(dir, 'for-each-ref', '--format=%(upstream)', 'refs/heads/chore/ci')).toBe('');
    // Asked again, it writes nothing over it.
    expect(await writeCi(dir, { freeBytes: async () => 500 * 1024 ** 3, protectedPaths: [] })).toMatchObject({ code: 'exists' });
  });
});

describe('the AGENTS.md offer', () => {
  const team = [
    { name: 'Lead', role: 'orchestrator', projectPath: '', savedPrompt: '' },
    { name: 'Frontend Engineer', role: 'worker', projectPath: '', savedPrompt: 'You are the frontend developer. You own the UI: components, pages.' },
  ];

  it('K1, A2. offers and writes nothing over a CLAUDE.md the project has, nor beside it', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }), 'CLAUDE.md': '# mine\n' });
    expect((await setupOffer(dir, noTeam)).claudeMd).toMatchObject({ state: 'present' });
    expect(await writeClaudeMd(dir, team)).toMatchObject({ code: 'exists' });
    expect(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8')).toBe('# mine\n');
    expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(false);
  });

  it('A1. a project with an AGENTS.md has its file: nothing is offered, and no CLAUDE.md is written to hide it', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }), 'AGENTS.md': '# mine\n' });
    expect((await setupOffer(dir, noTeam)).claudeMd).toEqual({ state: 'present', path: path.join(dir, 'AGENTS.md') });
    expect(await writeClaudeMd(dir, team)).toEqual({
      code: 'exists', path: path.join(dir, 'AGENTS.md'),
      error: `The project has an AGENTS.md already: ${path.join(dir, 'AGENTS.md')}. Tars writes nothing over it.`,
    });
    expect(fs.existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toBe('# mine\n');
  });

  it('A2, A5. whatever instruction file the project has is named as it is, and nothing is offered', async () => {
    for (const [file, article] of [['CLAUDE.md', 'a'], ['.claude/CLAUDE.md', 'a'], ['.claude/AGENTS.md', 'a'], ['CLAUDE.local.md', 'a']] as const) {
      const dir = project({ 'package.json': pkg({ test: 'vitest run' }), [file]: '# mine\n' });
      const at = path.join(dir, ...file.split('/'));
      expect((await setupOffer(dir, noTeam)).claudeMd, file).toEqual({ state: 'present', path: at });
      expect(await writeClaudeMd(dir, team), file).toMatchObject({ code: 'exists', path: at, error: `The project has ${article} ${path.join(...file.split('/'))} already: ${at}. Tars writes nothing over it.` });
      expect(fs.existsSync(path.join(dir, 'AGENTS.md')), file).toBe(false);
    }
    const both = project({ 'AGENTS.md': '# a\n', 'CLAUDE.md': '# c\n' });
    expect((await setupOffer(both, noTeam)).claudeMd).toEqual({ state: 'present', path: path.join(both, 'AGENTS.md') });
  });

  it('A5. what the first run says of it names the file the project has, or the one written', async () => {
    for (const file of ['AGENTS.md', 'CLAUDE.md', path.join('.claude', 'CLAUDE.md')]) {
      const dir = project({ [file.split(path.sep).join('/')]: '# mine\n' });
      expect(claudeMdSaid(dir, await writeClaudeMd(dir, team))).toEqual({ done: true, text: `It has its ${file} already: nothing was written over it.` });
    }
    const dir = project({});
    expect(claudeMdSaid(dir, await writeClaudeMd(dir, team))).toEqual({ done: true, text: 'Wrote AGENTS.md: the checks, each agent\'s area, and how a change is delivered.' });
  });

  it('A3. a project with neither is offered one AGENTS.md, and gets no CLAUDE.md', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }) });
    expect((await setupOffer(dir, team)).claudeMd).toMatchObject({ state: 'offer', path: path.join(dir, 'AGENTS.md') });
    expect(await writeClaudeMd(dir, team)).toEqual({ path: path.join(dir, 'AGENTS.md') });
    expect(fs.existsSync(path.join(dir, 'CLAUDE.md'))).toBe(false);
  });

  it('A6. an older Claude Code is offered the file it reads; an unknown one, AGENTS.md', () => {
    for (const older of ['2.1.280', '2.1.277', '2.1.276', '2.1.99', '2.0.300', '1.9.0']) expect(instructionsFileFor(older), older).toBe('CLAUDE.md');
    for (const other of ['2.1.281', '2.1.354', '2.2.0', '3.0.0', null, '', '2.1.276-beta.1']) expect(instructionsFileFor(other), String(other)).toBe('AGENTS.md');
  });

  it('A6, A7. the file offered is the file written and the file said, and never a second one', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }) });
    const at = path.join(dir, 'CLAUDE.md');
    const offer = (await setupOffer(dir, team, 'CLAUDE.md')).claudeMd as { state: string; path: string; content: string };
    expect(offer).toMatchObject({ state: 'offer', path: at });
    const written = await writeClaudeMd(dir, team, 'CLAUDE.md');
    expect(written).toEqual({ path: at });
    expect(fs.readFileSync(at, 'utf8')).toBe(offer.content);
    expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(false);
    expect(claudeMdSaid(dir, written).text).toBe('Wrote CLAUDE.md: the checks, each agent\'s area, and how a change is delivered.');
    expect((await setupOffer(dir, team)).claudeMd).toEqual({ state: 'present', path: at });
  });

  it('A8. a project with an AGENTS.override.md has its file: no AGENTS.md is offered to be hidden by it', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }), 'AGENTS.override.md': '# mine\n' });
    const at = path.join(dir, 'AGENTS.override.md');
    for (const file of ['AGENTS.md', 'CLAUDE.md'] as const) {
      expect((await setupOffer(dir, team, file)).claudeMd, file).toEqual({ state: 'present', path: at });
      expect(await writeClaudeMd(dir, team, file), file).toEqual({ code: 'exists', path: at, error: `The project has an AGENTS.override.md already: ${at}. Tars writes nothing over it.` });
    }
    expect(fs.readdirSync(dir).filter(f => /^(AGENTS|CLAUDE)\.md$/.test(f))).toEqual([]);
  });

  it('A9, L1. an older Claude Code and an AGENTS.md alone: no CLAUDE.md, so no import leaves an agent\'s folder', async () => {
    for (const has of ['AGENTS.md', '.claude/AGENTS.md']) {
      const dir = project({ 'package.json': pkg({ test: 'vitest run' }), [has]: '# mine\n' });
      const at = path.join(dir, ...has.split('/'));
      const wt = path.join(dir, '.worktrees', 'feat', 'one');
      git(dir, 'worktree', 'add', '-q', '-b', 'feat/one', wt, 'main');
      const sub = path.join(dir, 'sub');
      fs.mkdirSync(sub);
      const agentFolders = [wt, sub];
      const offer = (await setupOffer(dir, team, 'CLAUDE.md')).claudeMd;
      expect(offer, has).toEqual({ state: 'present', path: at, note: `Your Claude Code is too old to read ${has}. Update it to 2.1.281 or later, and your agents follow this file.` });
      const written = await writeClaudeMd(dir, team, 'CLAUDE.md');
      expect(written, has).toMatchObject({ code: 'exists', path: at, note: `Your Claude Code is too old to read ${has}. Update it to 2.1.281 or later, and your agents follow this file.` });
      expect(fs.existsSync(path.join(dir, 'CLAUDE.md')), has).toBe(false);
      expect(fs.readFileSync(at, 'utf8'), has).toBe('# mine\n');
      // A project with no instructions file still gets its full CLAUDE.md on an older Claude Code, and it imports nothing.
      const bare = project({ 'package.json': pkg({ test: 'vitest run' }) });
      expect(await writeClaudeMd(bare, team, 'CLAUDE.md')).toEqual({ path: path.join(bare, 'CLAUDE.md') });
      for (const file of [path.join(dir, 'CLAUDE.md'), path.join(bare, 'CLAUDE.md')]) {
        if (!fs.existsSync(file)) continue;
        for (const target of [...fs.readFileSync(file, 'utf8').matchAll(/(?:^|\s)@(\S+)/g)].map(m => path.resolve(path.dirname(file), m[1]))) {
          for (const folder of agentFolders) expect(target.startsWith(folder + path.sep), `${has}: ${target} leaves ${folder}`).toBe(false);
        }
      }
    }
    const both = project({ 'AGENTS.md': '# a\n', 'CLAUDE.md': '# c\n' });
    expect((await setupOffer(both, noTeam, 'CLAUDE.md')).claudeMd).toEqual({ state: 'present', path: path.join(both, 'CLAUDE.md') });
  });

  it('L2. gives an absolute path, names AGENTS.md in its refusal, and says plainly that this Claude Code is too old', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }), 'AGENTS.md': '# mine\n' });
    const offer = (await setupOffer(dir, team, 'CLAUDE.md')).claudeMd;
    expect(offer).toEqual({ state: 'present', path: path.join(dir, 'AGENTS.md'), note: 'Your Claude Code is too old to read AGENTS.md. Update it to 2.1.281 or later, and your agents follow this file.' });
    const written = await writeClaudeMd(dir, team, 'CLAUDE.md');
    expect(written).toMatchObject({ code: 'exists', path: path.join(dir, 'AGENTS.md'), error: `The project has an AGENTS.md already: ${path.join(dir, 'AGENTS.md')}. Tars writes nothing over it.` });
    expect(claudeMdSaid(dir, written).text).toBe('It has its AGENTS.md already: nothing was written over it. Your Claude Code is too old to read AGENTS.md. Update it to 2.1.281 or later, and your agents follow this file.');
  });

  it.skipIf(process.platform === 'win32')('A4. a CLAUDE.md that links to nothing is the project\'s: nothing is offered nor written', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }) });
    fs.symlinkSync('gone.md', path.join(dir, 'CLAUDE.md'));
    expect((await setupOffer(dir, noTeam)).claudeMd).toEqual({ state: 'present', path: path.join(dir, 'CLAUDE.md') });
    expect(await writeClaudeMd(dir, team)).toMatchObject({ code: 'exists' });
    expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(false);
  });

  it('K2. names the checks and the team\'s areas, in 40 lines at most, and is written on a yes', async () => {
    const dir = project({ 'package.json': pkg({ lint: 'eslint .', test: 'vitest run' }), 'package-lock.json': '{}' });
    const offer = (await setupOffer(dir, team)).claudeMd as { state: string; content: string };
    expect(offer.state).toBe('offer');
    for (const word of ['npm run lint', 'npm run test', 'Frontend Engineer', 'You own the UI', 'gate loop']) expect(offer.content, word).toContain(word);
    expect(offer.content.trim().split('\n').length).toBeLessThanOrEqual(40);
    expect(await writeClaudeMd(dir, team)).toMatchObject({ path: path.join(dir, 'AGENTS.md') });
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8')).toBe(offer.content);
  });
});

describe('the AGENTS.md shown is the one the deploy writes (the Audit on #888)', () => {
  const members = [
    { name: 'Orchestrator', character: 'robot', provider: 'claude', permissionMode: 'auto', skills: [], role: 'orchestrator', savedPrompt: 'You orchestrate.' },
    { name: 'Frontend', character: 'robot', provider: 'claude', permissionMode: 'auto', skills: [], savedPrompt: 'You own the UI of the shop.' },
  ] as Parameters<typeof plannedTeam>[0];

  it('P1. on a first run, with no agent yet, the offer names the team to deploy as it will be named', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }) });
    const offer = (await setupOffer(dir, claudeMdTeam(dir, [], plannedTeam(members, dir)))).claudeMd as { state: string; content: string };
    expect(offer.content).toContain(`**Orchestrator - ${path.basename(dir)}** (orchestrator)`);
    expect(offer.content).toContain(`**Frontend - ${path.basename(dir)}**: You own the UI of the shop.`);
    expect(offer.content).not.toContain('No agent yet');
  });

  it('P2. a plain folder: the offer read before the repository exists is byte for byte what the deploy writes after it', async () => {
    const dir = path.join(root, `plain-${++n}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), pkg({ test: 'vitest run' }));
    const fleet = [{ name: 'Old hand - x', role: 'worker', projectPath: dir, savedPrompt: 'Was here before.' }];
    const shown = ((await setupOffer(dir, claudeMdTeam(dir, fleet, plannedTeam(members, dir)))).claudeMd as { content: string }).content;
    expect((await gitInit(dir, { isProject: () => true })).success).toBe(true);
    expect(await writeClaudeMd(dir, claudeMdTeam(dir, fleet, plannedTeam(members, dir)))).toMatchObject({ path: path.join(dir, 'AGENTS.md') });
    expect(Buffer.compare(fs.readFileSync(path.join(dir, 'AGENTS.md')), Buffer.from(shown, 'utf8'))).toBe(0);
    expect(shown).toContain('Old hand - x');
  });

  it('P3. another team, another preview', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }) });
    const a = ((await setupOffer(dir, claudeMdTeam(dir, [], plannedTeam(members, dir)))).claudeMd as { content: string }).content;
    const b = ((await setupOffer(dir, claudeMdTeam(dir, [], plannedTeam([members[0]], dir)))).claudeMd as { content: string }).content;
    expect(a).not.toBe(b);
    expect(b).not.toContain('Frontend');
  });
});

describe('the whole team', () => {
  it('T1. is the project\'s own agents, never another project\'s nor a chat\'s runner', () => {
    const fleet = [
      { id: 'a', projectPath: '/p/shop' }, { id: 'b', projectPath: '/p/shop', kind: 'chat' as const },
      { id: 'c', projectPath: '/p/other' }, { id: 'd', projectPath: '/p/shop' },
    ];
    expect(teamOf('/p/shop', fleet).map(a => a.id)).toEqual(['a', 'd']);
  });
});

const roomy = async () => 500 * 1024 ** 3;
/** A worktree as an agent's own: on a branch with a commit of its own, merged into main, its HEAD idle for hours. */
function mergedAgentWorktree(dir: string, branch: string): string {
  const wt = path.join(dir, '.worktrees', ...branch.split('/'));
  git(dir, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
  fs.writeFileSync(path.join(wt, `${branch.replace(/\//g, '-')}.txt`), branch);
  git(wt, 'add', '.');
  git(wt, 'commit', '-q', '-m', 'x');
  git(dir, 'merge', '-q', '--ff-only', branch);
  const when = new Date(Date.now() - 3 * 3600_000);
  const gitDir = path.resolve(wt, git(wt, 'rev-parse', '--git-dir'));
  for (const f of ['HEAD', path.join('logs', 'HEAD')]) if (fs.existsSync(path.join(gitDir, f))) fs.utimesSync(path.join(gitDir, f), when, when);
  return wt;
}

describe('the Audit\'s FIX FIRST on #586', () => {
  it('F1. never prunes an agent\'s own worktree to write the CI, and names what it pruned', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }), 'package-lock.json': '{}' });
    const own = mergedAgentWorktree(dir, 'feat/frontend');
    const other = mergedAgentWorktree(dir, 'feat/done');
    const written = await writeCi(dir, { freeBytes: roomy, protectedPaths: [own] });
    expect(written).toMatchObject({ branch: 'chore/ci', pruned: ['feat/done'] });
    expect(fs.existsSync(own)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
  });

  it('F2. offers a workflow that can pass its first run', async () => {
    const noLock = (await setupOffer(project({ 'package.json': pkg({ test: 'vitest run' }) }), noTeam)).ci as { content: string; checks: string[] };
    expect(noLock.checks[0]).toBe('npm install');
    expect(noLock.content).not.toMatch(/cache:/);
    const pnpm = (await setupOffer(project({ 'package.json': pkg({ test: 'vitest run' }), 'pnpm-lock.yaml': '' }), noTeam)).ci as { content: string };
    expect(pnpm.content).toMatch(/pnpm\/action-setup@v4\n {8}with:\n {10}version: 9/);
    const pinned = (await setupOffer(project({ 'package.json': pkg({ test: 'vitest run' }, { packageManager: 'pnpm@8.15.4' }), 'pnpm-lock.yaml': '' }), noTeam)).ci as { content: string };
    expect(pinned.content).toMatch(/pnpm\/action-setup@v4\n {6}- uses: actions\/setup-node/);
    const py = (await setupOffer(project({ 'requirements.txt': 'flask\n', 'tests/test_a.py': '' }), noTeam)).ci as { content: string };
    expect(py.content.indexOf('pip install -r requirements.txt pytest')).toBeGreaterThan(-1);
    expect(py.content.indexOf('pip install -r requirements.txt pytest')).toBeLessThan(py.content.indexOf('run: pytest'));
  });

  it('F3. takes only a project Tars knows, never the home folder nor a root', () => {
    const known = ['/Users/u/projects/shop'];
    expect(acceptedProject('/Users/u/projects/shop', known, '/Users/u')).toBe('/Users/u/projects/shop');
    expect(acceptedProject('/Users/u/projects/shop/', known, '/Users/u')).toBe('/Users/u/projects/shop');
    for (const bad of ['/Users/u/projects/other', '/Users/u', '/', 'relative/shop', 42, undefined]) expect(acceptedProject(bad, [...known, '/Users/u', '/'], '/Users/u'), String(bad)).toBeUndefined();
  });

  it('F4. leaves nothing behind when the write fails after the worktree, so the next yes can try again', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }), 'package-lock.json': '{}', '.github': 'not a folder\n' });
    const failed = await writeCi(dir, { freeBytes: roomy, protectedPaths: [] });
    expect(failed).toMatchObject({ code: 'write_failed' });
    expect(git(dir, 'branch', '--list', 'chore/ci')).toBe('');
    expect(fs.existsSync(path.join(dir, '.worktrees', 'chore', 'ci'))).toBe(false);
  });

  it('F4. commits under Tars\'s name when git has an email and no name', async () => {
    const dir = project({ 'package.json': pkg({ test: 'vitest run' }), 'package-lock.json': '{}' });
    git(dir, 'config', 'user.useConfigOnly', 'true');
    git(dir, 'config', 'user.email', 'someone@example.com');
    expect(await writeCi(dir, { freeBytes: roomy, protectedPaths: [] })).toMatchObject({ branch: 'chore/ci' });
  });
});
