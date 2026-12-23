/**
 * What a packed application says, read before it is signed (BAC-1129): electron-builder's afterPack
 * (scripts/after-pack.cjs) runs it, and what it finds stops the build. The rules are public-text.mjs's: a private name,
 * a path of this machine, a session link, comments included, since tsc and the bundles keep them.
 *
 * Read: every file of app.asar and beside it, and Info.plist on macOS. A private name is looked for in what Tars writes, never under
 * node_modules, where it is the name of somebody else's author; a path of this machine everywhere, the binaries built
 * here included, by their bytes. Not read: a picture's pixels, and Electron's own files.
 *
 * A name the list marks "warn until <ticket>" is told and stops nothing. Without the list the build stops, unless
 * TARS_NO_PRIVATE_LIST=1 says that none can be here, or it is a sandbox build, which nobody gets.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { maskPath, nameFinder } from './name-words.mjs';
import { NAME, PATH, namesFor, textReader } from './public-text.mjs';

const SHOWN = 60;
const SHORT = 'package-text: app.asar ends before a file it lists';
/** How long the archive may take to be whole: @electron/asar returns before its last bytes are written. */
const WHOLE_MS = 30_000;
/** The first bytes of a Mach-O file, thin or universal, in either byte order. */
const MACHO = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca']);

/** `length` bytes of an open file, or an error when it ends before them. */
function bytesAt(fd, position, length) {
  const bytes = Buffer.alloc(length);
  for (let got = 0; got < length;) {
    const n = readSync(fd, bytes, got, length - got, position + got);
    if (n === 0) throw new Error(SHORT);
    got += n;
  }
  return bytes;
}

/** An asar archive's header, a JSON tree of its files, and where the first of them starts. */
function headerOf(archive) {
  const fd = openSync(archive, 'r');
  try {
    const sizes = bytesAt(fd, 0, 16);
    return { base: 8 + sizes.readUInt32LE(4), header: JSON.parse(bytesAt(fd, 16, sizes.readUInt32LE(12)).toString('utf8')) };
  } finally {
    closeSync(fd);
  }
}

/** The files of an archive, one at a time: [path, bytes], or [path, null, target] for a link. */
function* archived(archive) {
  const { base, header } = headerOf(archive);
  const fd = openSync(archive, 'r');
  function* walk(node, path) {
    for (const [name, entry] of Object.entries(node.files)) {
      const inside = path ? `${path}/${name}` : name;
      if (entry.files) yield* walk(entry, inside);
      else if (entry.link) yield [inside, null, entry.link];
      // An unpacked file is read where it is, beside the archive.
      else if (!entry.unpacked) yield [inside, bytesAt(fd, base + Number(entry.offset), entry.size)];
    }
  }
  try {
    yield* walk(header, '');
  } finally {
    closeSync(fd);
  }
}

function* beside(dir, path = '') {
  for (const entry of readdirSync(join(dir, path), { withFileTypes: true })) {
    const inside = path ? `${path}/${entry.name}` : entry.name;
    if (entry.isDirectory()) yield* beside(dir, inside);
    else if (entry.isSymbolicLink()) yield [inside, null, readlinkSync(join(dir, inside))];
    else if (entry.isFile() && inside !== 'app.asar') yield [inside, readFileSync(join(dir, inside))];
  }
}

/**
 * Takes the debug entries out of each Mach-O file that holds this home, and signs the file again ad hoc, since macOS
 * loads no arm64 code whose signature is broken; electron-builder then signs it with the rest. Before checkPackage,
 * which stops the build on a path still there. No keychain is asked: `--sign -` uses no identity.
 */
export function stripBuildPaths(resources, { home = homedir(), run = execFileSync, log = console.log } = {}) {
  const homeBytes = Buffer.from(home);
  const unpacked = 'app.asar.unpacked';
  if (!existsSync(join(resources, unpacked))) return;
  for (const [path, bytes] of beside(resources, unpacked)) {
    if (!bytes || !MACHO.has(bytes.subarray(0, 4).toString('hex')) || !bytes.includes(homeBytes)) continue;
    run('strip', ['-S', join(resources, path)], { stdio: ['ignore', 'ignore', 'pipe'] });
    run('codesign', ['--force', '--sign', '-', join(resources, path)], { stdio: ['ignore', 'ignore', 'pipe'] });
    log(`  • package-text: debug entries taken out of ${path}`);
  }
}

/** Waits until the archive holds every file it lists. */
async function whole(archive) {
  for (const until = Date.now() + WHOLE_MS; ; await new Promise(done => setTimeout(done, 100))) {
    try {
      const { base, header } = headerOf(archive);
      let end = base;
      const measure = node => {
        for (const entry of Object.values(node.files)) {
          if (entry.files) measure(entry);
          else if (entry.offset !== undefined) end = Math.max(end, base + Number(entry.offset) + entry.size);
        }
      };
      measure(header);
      if (statSync(archive).size >= end) return;
      if (Date.now() > until) throw new Error(SHORT);
    } catch (err) {
      if (Date.now() > until) throw err;
    }
  }
}

/** Reads the application packed in `resources`, and the files `also` names, and throws what must not ship, by file and line. */
export async function checkPackage(resources, { env = process.env, home = homedir(), sandbox = false, also = [], log = console.log } = {}) {
  const archive = join(resources, 'app.asar');
  if (!existsSync(archive)) throw new Error('package-text: no app.asar in this package: nothing was read, the build stops');
  const entries = namesFor(sandbox ? { ...env, TARS_NO_PRIVATE_LIST: '1' } : env, home);
  if (!entries) log('  • package-text: names NOT CHECKED: no private list on this machine');
  const read = textReader({ entries, home });
  const find = entries ? nameFinder(entries) : () => [];
  const homeBytes = Buffer.from(home);
  const ofThisMachine = home.split(/[\\/]+/).filter(Boolean).length > 1;

  const stops = [];
  const told = [];
  let count = 0;
  const look = (path, bytes, target) => {
    const names = !/(?:^|\/)node_modules\//.test(path);
    const inPath = names ? find(path) : [];
    const shown = maskPath(path, inPath);
    for (const [, , e] of inPath.slice(0, 1)) (e.mode === 'warn' ? told : stops).push(`${shown}: ${NAME}, in its path${e.until ? ` (until ${e.until})` : ''}`);
    if (!bytes) {
      if (read(target, { names: false }).length) stops.push(`${shown}: ${PATH}, in a link`);
      return;
    }
    count++;
    if (bytes.subarray(0, 8000).includes(0)) {
      if (ofThisMachine && bytes.includes(homeBytes)) stops.push(`${shown}: ${PATH}, in a binary`);
      return;
    }
    for (const { what, line, until } of read(bytes.toString('utf8'), { names })) {
      (until ? told : stops).push(`${shown}: ${what}, line ${line}${until ? ` (until ${until})` : ''}`);
    }
  };
  await whole(archive);
  for (const [path, bytes, target] of archived(archive)) look(`app.asar/${path}`, bytes, target);
  if (count === 0) throw new Error('package-text: app.asar holds no file: nothing was read, the build stops');
  for (const [path, bytes, target] of beside(resources)) look(path, bytes, target);
  for (const file of also) look(basename(file), readFileSync(file));

  const listed = lines => [...lines.slice(0, SHOWN), ...(lines.length > SHOWN ? [`and ${lines.length - SHOWN} more`] : [])].map(l => `    ${l}`).join('\n');
  if (told.length) log(`  • package-text: told, not stopping:\n${listed(told)}`);
  if (stops.length) throw new Error(`package-text: this application would ship what stays on this machine; nothing was signed:\n${listed(stops)}`);
  log(`  • package-text: ${count} files read, nothing of this machine in them`);
}
