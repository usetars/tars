import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createPackage } from '@electron/asar';

/**
 * What ships in the application is read before it is signed (BAC-1129): scripts/package-text.mjs, run by
 * electron-builder's afterPack. Every name here is made up. How it can fail, written before the code:
 *
 *  1. A private name, a path of this machine or a session link ships in Tars's own code, a comment or a file's name:
 *     inside the archive, beside it, or in a bundled server.
 *  2. A path of this machine ships in someone else's module, or in a binary compiled here.
 *  3. The build goes on: the check runs after the signature, or its finding does not stop it.
 *  4. The refusal says the name, or not where it is.
 *  5. A clean package is refused: another person's name in a module's licence, a picture, a path of another machine.
 *  6. Nothing was read, or the names were not, and the build goes on in silence.
 *  7. A name marked "warn until <ticket>" stops every build before that ticket lands.
 *  8. A binary built here is stopped for its debug entries, which can be taken out. Or a binary that names nothing is
 *     rewritten, and the signature its author gave it is lost.
 *  9. The archive is read while it is still being written, and a clean build stops.
 * 10. On macOS, the application's Info.plist, written from package.json outside the resources folder, is not read.
 */

type Check = (resources: string, options: { env: NodeJS.ProcessEnv; home: string; sandbox?: boolean; log?: (line: string) => void }) => Promise<void>;

const ROOT = path.resolve(__dirname, '..', '..');
let dir: string;
let home: string;
let resources: string;
let env: NodeJS.ProcessEnv;
let check: Check;
let said: string[];

beforeEach(async () => {
  ({ checkPackage: check } = await import(path.join(ROOT, 'scripts', 'package-text.mjs')) as { checkPackage: Check });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-text-'));
  home = path.join(dir, 'home', 'zorvath');
  resources = path.join(dir, 'Resources');
  const list = path.join(dir, 'names.txt');
  fs.writeFileSync(list, 'Zorvath\nQuillon Bay\n[warn until BAC-1] Marblewick\n');
  env = { TARS_PRIVATE_NAMES: list };
  said = [];
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const CLEAN: Record<string, string | Buffer> = {
  'electron/dist/main.js': '// starts the app\nconsole.log(1);\n',
  'out/index.html': '<p>Tars</p>',
  'node_modules/dep/index.js': '// by Zorvath, in /home/someone/dep\n',
  'node_modules/dep/dep.node': Buffer.from([0, 1, 2, 3]),
};

/** A packed application: `inside` goes in the archive, `beside` in the resources folder. */
async function pack(inside: Record<string, string | Buffer> = {}, beside: Record<string, string | Buffer> = {}): Promise<void> {
  const app = path.join(dir, 'app');
  const put = (root: string, files: Record<string, string | Buffer>) => {
    for (const [rel, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), data);
    }
  };
  put(app, { ...CLEAN, ...inside });
  put(resources, { 'mcp-vault/dist/bundle.js': 'run();\n', 'icon.icns': Buffer.from([0, 0, 1]), ...beside });
  await createPackage(app, path.join(resources, 'app.asar'));
}

const run = (more: { sandbox?: boolean } = {}) => check(resources, { env, home, log: line => { said.push(line); }, ...more });
async function refusal(more: { sandbox?: boolean } = {}): Promise<string> {
  const err = await run(more).then(() => null, (e: Error) => e);
  expect(err, 'the build stops').toBeInstanceOf(Error);
  expect(err!.message + said.join('\n')).not.toMatch(/zorvath|quillon|marblewick|session_01/i);
  return err!.message;
}

describe('the text of a packed application', () => {
  it('5: a clean one passes, and says what it read', async () => {
    await pack();
    await run();
    expect(said.join('\n')).toMatch(/package-text: \d+ files read/);
  });

  it('1, 4: stops on a name in Tars\'s own code, comments included, and says where', async () => {
    await pack({ 'electron/dist/core/a.js': 'let a;\n// for Zorvath\n', 'skills/b/SKILL.md': 'x\n\nQuillonBay\n' });
    const message = await refusal();
    expect(message).toContain('app.asar/electron/dist/core/a.js: a private name, line 2');
    expect(message).toContain('app.asar/skills/b/SKILL.md: a private name, line 3');
  });

  it('1, 4: stops on a name in a bundled server, and in a file\'s own name, which it hides', async () => {
    await pack({}, { 'mcp-vault/dist/bundle.js': '/* Zorvath */', 'hooks/zorvath.sh': 'exit 0\n' });
    const message = await refusal();
    expect(message).toContain('mcp-vault/dist/bundle.js: a private name, line 1');
    expect(message).toContain('hooks/**********: a private name, in its path');
  });

  it('1: stops on a session link', async () => {
    await pack({ 'electron/dist/main.js': 'x;\n// https://claude.ai/code/' + 'session_01AbCdEf\n' });
    expect(await refusal()).toContain('app.asar/electron/dist/main.js: a session link, line 2');
  });

  it('2: stops on a path of this machine, in a module and in a binary too', async () => {
    await pack({
      'electron/dist/main.js': `// ${home}/tars\n`,
      'node_modules/dep/index.js': `x;\nrequire("${home}/dep");\n`,
      'node_modules/dep/dep.node': Buffer.concat([Buffer.from([0, 1]), Buffer.from(`${home}/build/dep.cc`), Buffer.from([0])]),
    });
    const message = await refusal();
    expect(message).toContain('app.asar/electron/dist/main.js: a path of this machine, line 1');
    expect(message).toContain('app.asar/node_modules/dep/index.js: a path of this machine, line 2');
    expect(message).toContain('app.asar/node_modules/dep/dep.node: a path of this machine, in a binary');
  });

  it('6: an application with no archive, or no text in it, was not read: the build stops', async () => {
    fs.mkdirSync(resources, { recursive: true });
    expect(await refusal()).toContain('nothing was read');
    const empty = path.join(dir, 'empty');
    fs.mkdirSync(empty);
    await createPackage(empty, path.join(resources, 'app.asar'));
    expect(await refusal()).toContain('nothing was read');
  });

  it('9: an archive still being written is waited for', async () => {
    await pack({ 'electron/dist/last.js': '// for Zorvath\n' });
    await run().catch(() => {});
    const archive = path.join(resources, 'app.asar');
    const whole = fs.readFileSync(archive);
    fs.writeFileSync(archive, whole.subarray(0, whole.length - 5));
    setTimeout(() => fs.writeFileSync(archive, whole), 300);
    expect(await refusal()).toContain('app.asar/electron/dist/last.js: a private name, line 1');
  });

  it.runIf(process.platform !== 'win32')('2: a link to this machine is a path of it', async () => {
    await pack();
    fs.symlinkSync(path.join(home, 'tars'), path.join(resources, 'here'));
    expect(await refusal()).toContain('here: a path of this machine, in a link');
  });

  it('6: without the private list a build stops, a sandbox one says so, and the other rules hold', async () => {
    env = { TARS_PRIVATE_NAMES: path.join(dir, 'none.txt') };
    await pack();
    expect(await refusal()).toContain('no private list');
    await run({ sandbox: true });
    expect(said.join('\n')).toContain('NOT CHECKED');
    env.TARS_NO_PRIVATE_LIST = '1';
    await run();
    await pack({ 'electron/dist/main.js': `// ${home}/tars\n` });
    expect(await refusal()).toContain('a path of this machine');
  });

  it('7: a name marked "warn until" is told, and stops nothing', async () => {
    await pack({ 'electron/dist/main.js': '// Marblewick\n' });
    await run();
    expect(said.join('\n')).toContain('app.asar/electron/dist/main.js: a private name, line 1 (until BAC-1)');
  });

  it('8: debug entries are taken out first, and no other binary is touched', async () => {
    const { stripBuildPaths } = await import(path.join(ROOT, 'scripts', 'package-text.mjs')) as {
      stripBuildPaths: (resources: string, options: { home: string; run: (file: string, args: string[]) => void; log: () => void }) => void;
    };
    const macho = (text: string) => Buffer.concat([Buffer.from('cffaedfe00000000', 'hex'), Buffer.from(text), Buffer.from([0])]);
    const built = 'app.asar.unpacked/node_modules/a/build/Release/a.node';
    const theirs = 'app.asar.unpacked/node_modules/b/prebuilds/b.node';
    const text = 'app.asar.unpacked/node_modules/a/config.txt';
    await pack({}, { [built]: macho(`OSO ${home}/a.o`), [theirs]: macho('OSO /Users/runner/b.o'), [text]: 'x' });
    expect(await refusal()).toContain(`${built}: a path of this machine, in a binary`);
    const steps: string[] = [];
    stripBuildPaths(resources, {
      home,
      log: () => {},
      // strip and codesign, which only a Mac has: the first writes the file without its entries.
      run: (tool, args) => {
        const file = args.at(-1)!;
        steps.push(`${tool} ${path.relative(resources, file).split(path.sep).join('/')}`);
        if (tool === 'strip') fs.writeFileSync(file, macho('stripped'));
      },
    });
    expect(steps).toEqual([`strip ${built}`, `codesign ${built}`]);
    await run();
    expect(fs.readFileSync(path.join(resources, theirs))).toEqual(macho('OSO /Users/runner/b.o'));
  });

  it('10: on macOS, afterPack reads Info.plist with the rest', async () => {
    const { default: hook } = await import(path.join(ROOT, 'scripts', 'after-pack.cjs')) as { default: (context: unknown) => Promise<void> };
    resources = path.join(dir, 'Tars.app', 'Contents', 'Resources');
    await pack();
    fs.writeFileSync(path.join(resources, '..', 'Info.plist'), '<plist>\n<string>https://claude.ai/code/' + 'session_01AbCdEf</string>\n</plist>\n');
    const context = { appOutDir: dir, electronPlatformName: 'darwin', packager: { config: {}, appInfo: { productFilename: 'Tars' } } };
    const before = process.env.TARS_PRIVATE_NAMES;
    process.env.TARS_PRIVATE_NAMES = env.TARS_PRIVATE_NAMES;
    try {
      await expect(hook(context)).rejects.toThrow('Info.plist: a session link, line 2');
    } finally {
      if (before === undefined) delete process.env.TARS_PRIVATE_NAMES;
      else process.env.TARS_PRIVATE_NAMES = before;
    }
  });

  it('3: electron-builder runs it in afterPack, before anything is signed, and its refusal stops the pack', async () => {
    const { afterPack } = await import(path.join(ROOT, 'scripts', 'after-pack.cjs')) as { afterPack?: unknown; default: unknown };
    const hook = (afterPack ?? (await import(path.join(ROOT, 'scripts', 'after-pack.cjs')) as { default: unknown }).default) as (context: unknown) => Promise<void>;
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.build.afterPack).toBe('scripts/after-pack.cjs');
    resources = path.join(dir, 'resources');
    await pack({ 'electron/dist/main.js': '// https://claude.ai/code/' + 'session_01AbCdEf\n' });
    const context = { appOutDir: dir, electronPlatformName: 'linux', packager: { config: pkg.build, appInfo: { productFilename: 'Tars' } } };
    const before = process.env.TARS_PRIVATE_NAMES;
    process.env.TARS_PRIVATE_NAMES = env.TARS_PRIVATE_NAMES;
    try {
      await expect(hook(context)).rejects.toThrow('a session link, line 1');
    } finally {
      if (before === undefined) delete process.env.TARS_PRIVATE_NAMES;
      else process.env.TARS_PRIVATE_NAMES = before;
    }
  });
});
