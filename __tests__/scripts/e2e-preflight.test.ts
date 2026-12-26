import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { specsAsked, whatIsMissing } from '../../e2e/preflight.mjs';
import { apiPort } from '../../e2e/ports.mjs';

/**
 * What an E2E run needs, looked at before its first spec (e2e/preflight.mjs), and the ports no suite may take
 * (e2e/ports.mjs). From the owner's list of 21/12 (BAC-1063).
 *
 * How it fails, written before the code:
 * 1. A suite takes a port of the installed Tars (31415 its API, 31416 the bridge, 31417 the endpoint proxy), itself
 *    or through the two ports after its own, and nothing says so: note-message and waits-digest never started on a
 *    Mac with Tars open.
 * 2. The ports beside those are refused too (31412, 31418), which suites use.
 * 3. A port taken by another run is not seen, is looked for without the run's offset, or is not named with the spec
 *    that needs it and what to do.
 * 4. A run of one spec is refused for what another spec needs.
 * 5. A spec named with its line, by a part of its name or by its absolute path is not recognised, and every spec is
 *    looked at instead; or an option's value (--grep word) is taken for a file and nothing is looked at.
 * 6. An MCP server's bundle a spec starts is missing and the run starts; or it is there and the run is refused.
 * 7. The benches, the live specs and the matrix, which a default run leaves out, hold it back.
 * 8. A real spec's port or bundle is written in a way this does not read, so nothing is ever refused.
 * 9. A spec names a server the repository no longer has, to check that it goes (dead-mcp-servers), and the whole run
 *    is refused for a bundle nobody can build; or, with it, a server of the repository that is not built passes too.
 */

const REPO = path.resolve(__dirname, '..', '..');

describe('the ports of the installed Tars', () => {
  it('1, 2. refused to every suite whose three ports meet them, and only those', () => {
    for (const base of [31413, 31414, 31415, 31416, 31417]) expect(() => apiPort(base), String(base)).toThrow(/installed Tars/);
    for (const base of [31412, 31418]) expect(() => apiPort(base), String(base)).not.toThrow();
  });

  it('1. no spec of the repository takes one', () => {
    const dir = path.join(REPO, 'e2e');
    const refused: string[] = [];
    for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.spec.ts'))) {
      for (const [, call] of fs.readFileSync(path.join(dir, file), 'utf8').matchAll(/apiPort\(([^)]*)\)/g)) {
        for (const [base] of call.matchAll(/\b\d{5}\b/g)) {
          try { apiPort(Number(base)); } catch { refused.push(`${file}: ${base}`); }
        }
      }
    }
    expect(refused).toEqual([]);
  });
});

describe('before the first spec', () => {
  let root: string;
  let server: net.Server;
  let port: number;
  const spec = (name: string, text: string) => fs.writeFileSync(path.join(root, 'e2e', name), text);
  /** A server the repository has, not built. */
  const serverOfOurs = (name: string) => {
    fs.mkdirSync(path.join(root, name), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'mcp-orchestrator', 'package.json'), path.join(root, name, 'package.json'));
  };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-preflight-'));
    fs.mkdirSync(path.join(root, 'e2e'));
    server = net.createServer();
    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()); });
    port = (server.address() as net.AddressInfo).port;
    // The busy port is this suite's base moved by an offset of 7.
    spec('busy.spec.ts', `const port = apiPort(newInterface ? ${port - 7} : ${port - 7});\n`);
    spec('plain.spec.ts', 'const nothing = 1;\n');
    spec('server.spec.ts', "spawn(node, [path.resolve('mcp-one', 'dist', 'bundle.js')]);\n");
    serverOfOurs('mcp-one');
  });
  afterEach(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); });
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('3, 4. names a port taken at this run\'s offset, its spec and what to do, for that spec only', async () => {
    const lines = await whatIsMissing({ root, args: ['test', 'e2e/busy.spec.ts'], offset: 7 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`port ${port} is already taken`);
    expect(lines[0]).toContain('e2e/busy.spec.ts');
    expect(lines[0]).toContain('E2E_PORT_OFFSET');
    expect(await whatIsMissing({ root, args: ['test', 'e2e/plain.spec.ts'], offset: 7 })).toEqual([]);
  });

  it('6. names a bundle that is not built and the command that builds it, and is silent once it is', async () => {
    const args = ['test', 'e2e/server.spec.ts'];
    const lines = await whatIsMissing({ root, args, offset: 0 });
    expect(lines).toEqual([expect.stringMatching(/^mcp-one\/dist\/bundle\.js is not built, and e2e\/server\.spec\.ts start it: \(cd mcp-one && npm ci && npm run build\)$/)]);
    fs.mkdirSync(path.join(root, 'mcp-one', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'mcp-one', 'dist', 'bundle.js'), '');
    expect(await whatIsMissing({ root, args, offset: 0 })).toEqual([]);
  });

  it('9. a server the repository no longer has holds nothing back, and one of ours not built still does', async () => {
    spec('gone.spec.ts', "const old = path.join(app, 'mcp-gone', 'dist', 'bundle.js');\n");
    expect(await whatIsMissing({ root, args: ['test', 'e2e/gone.spec.ts'], offset: 0 })).toEqual([]);
    const lines = await whatIsMissing({ root, args: ['test', 'e2e/gone.spec.ts', 'e2e/server.spec.ts'], offset: 0 });
    expect(lines).toEqual([expect.stringMatching(/^mcp-one\/dist\/bundle\.js is not built/)]);
  });

  it('9. the repository\'s own spec of the servers that are gone can start', async () => {
    fs.copyFileSync(path.join(REPO, 'e2e', 'dead-mcp-servers.spec.ts'), path.join(root, 'e2e', 'dead-mcp-servers.spec.ts'));
    const lines = await whatIsMissing({ root, args: ['test', 'dead-mcp-servers'], offset: 0 });
    expect(lines.filter(l => l.includes('is not built'))).toEqual([]);
  });

  it('5, 7. reads the specs a command asks for', () => {
    spec('slow.bench.spec.ts', '');
    spec('real.live.spec.ts', '');
    spec('cli-matrix.spec.ts', '');
    const all = ['e2e/busy.spec.ts', 'e2e/plain.spec.ts', 'e2e/server.spec.ts'];
    expect(specsAsked(root, ['test'])).toEqual(all);
    expect(specsAsked(root, ['test', '--grep', 'word'])).toEqual(all);
    expect(specsAsked(root, ['test', 'e2e/busy.spec.ts:12'])).toEqual(['e2e/busy.spec.ts']);
    expect(specsAsked(root, ['test', 'busy', 'plain.spec'])).toEqual(['e2e/busy.spec.ts', 'e2e/plain.spec.ts']);
    expect(specsAsked(root, ['test', path.join(root, 'e2e', 'server.spec.ts')])).toEqual(['e2e/server.spec.ts']);
    expect(specsAsked(root, ['test', 'e2e/real.live.spec.ts'])).toEqual(['e2e/real.live.spec.ts']);
  });

  it('8. reads the repository\'s own specs: the bundle and the ports note-message needs', async () => {
    fs.copyFileSync(path.join(REPO, 'e2e', 'note-message.spec.ts'), path.join(root, 'e2e', 'note-message.spec.ts'));
    serverOfOurs('mcp-orchestrator');
    const own = net.createServer();
    const at = Number(/apiPort\(newInterface \? \d+ : (\d+)\)/.exec(fs.readFileSync(path.join(REPO, 'e2e', 'note-message.spec.ts'), 'utf8'))![1]);
    // Its base moved to a free port of this machine, so the case holds whatever else runs here.
    await new Promise<void>(resolve => { own.listen(0, '127.0.0.1', () => resolve()); });
    try {
      const offset = (own.address() as net.AddressInfo).port - at;
      const lines = await whatIsMissing({ root, args: ['test', 'note-message'], offset });
      expect(lines.some(l => l.startsWith('mcp-orchestrator/dist/bundle.js is not built'))).toBe(true);
      expect(lines.some(l => l.startsWith(`port ${at + offset} is already taken`))).toBe(true);
    } finally {
      await new Promise<void>(resolve => { own.close(() => resolve()); });
    }
  });
});
