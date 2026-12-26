import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Where an E2E run listens (e2e/ports.mjs), and that three runs fit on one machine side by side.
 *
 * How it fails, written before the code:
 * 1. With nothing set, or an empty value, a number moves: every run there is changes.
 * 2. A negative offset is refused, or read as 0, which puts the run on another run's ports. No positive one leaves
 *    room for a second run: the suites take 31301 to 32166, and Linux hands out 32768 and up itself.
 * 3. `next dev` and the suites do not move together, or one of a suite's three ports does not follow.
 * 4. An offset out of range, or not a whole number, is taken: -2001 would soon put `next dev` under 1024, which a
 *    user may not listen on, and "9OO" would be another run's ports.
 * 5. The three runs OPERATIONS.md names (0, -900, -1800) share a port, because a suite took a new number too high
 *    or too low; or one of them reaches 32768.
 * 6. A suite listens on a number that does not go through ports.mjs, so its run meets another one whatever it is set to.
 */

const E2E = path.resolve(__dirname, '..', '..', 'e2e');
const RUNS = [0, -900, -1800];
type Ports = { PORT_OFFSET: number; DEV_PORT: number; DEV_URL: string; apiPort: (base: number) => string };

async function portsAt(offset: string | undefined): Promise<Ports> {
  vi.resetModules();
  vi.stubEnv('E2E_PORT_OFFSET', offset);
  vi.stubEnv('DOROTHY_DEV_URL', undefined);
  return await import('../../e2e/ports.mjs') as unknown as Ports;
}

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

/** The code of every file of e2e/, its comments left out: a port named in a sentence is not one a suite takes. */
function code(): Array<{ file: string; text: string }> {
  return fs.readdirSync(E2E, { recursive: true, encoding: 'utf8' })
    .filter(f => /\.(ts|mjs)$/.test(f))
    .map(file => ({
      file,
      text: fs.readFileSync(path.join(E2E, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1'),
    }));
}

const INSTALLED = [31415, 31416, 31417];
/** Every number a suite writes for a port: the app takes it and the two after it. */
function bases(): number[] {
  const found = code().flatMap(({ text }) => [...text.matchAll(/(?<![\w.#])3[12]\d{3}(?![\w.])/g)].map(m => Number(m[0])));
  // 32766 is the length of a Windows command line, in codex-big-memory.spec.ts.
  return [...new Set(found)].filter(n => n !== 32766 && !INSTALLED.includes(n));
}

describe('where an E2E run listens', () => {
  it('1. where it always has, with nothing set', async () => {
    for (const unset of [undefined, '', '0']) {
      const { PORT_OFFSET, DEV_PORT, DEV_URL, apiPort } = await portsAt(unset);
      expect([PORT_OFFSET, DEV_PORT, DEV_URL, apiPort(31498)]).toEqual([0, 3100, 'http://localhost:3100', '31498']);
    }
  });

  it('2, 3. `next dev` and the suites move together, down as well as up', async () => {
    for (const [offset, dev, api] of [['-900', 2200, '30598'], ['-1800', 1300, '29698'], ['-2000', 1100, '29498'], ['50', 3150, '31548'], ['20000', 23100, '51498']] as const) {
      const { DEV_PORT, DEV_URL, apiPort } = await portsAt(offset);
      expect([DEV_PORT, DEV_URL, apiPort(31498)]).toEqual([dev, `http://localhost:${dev}`, api]);
    }
  });

  it('4. an offset it cannot take is refused, never read as another one', async () => {
    for (const wrong of ['-2001', '20001', '-', '--900', '-9.5', '1.5', '9OO', ' 900', '1e3', 'auto']) {
      await expect(portsAt(wrong), JSON.stringify(wrong)).rejects.toThrow(/E2E_PORT_OFFSET must be a whole number/);
    }
  });
});

describe('three runs side by side', () => {
  it('5. never share a port, and stay below what Linux hands out', async () => {
    const all = bases();
    expect(all.length).toBeGreaterThan(200);
    const taken = new Map<number, number>();
    const met: string[] = [];
    for (const offset of RUNS) {
      const { DEV_PORT, apiPort } = await portsAt(String(offset));
      const ports = new Set([DEV_PORT, ...all.flatMap(base => {
        // Its own two bases beside the installed Tars's are refused by apiPort, and no suite passes them to it.
        if (INSTALLED.some(p => p >= base && p <= base + 2)) return [];
        const first = Number(apiPort(base));
        return [first, first + 1, first + 2];
      })]);
      for (const port of ports) {
        if (taken.has(port)) met.push(`${port}: ${taken.get(port)} and ${offset}`);
        taken.set(port, offset);
        if (port >= 32_768) met.push(`${port}: ${offset} is in Linux's own range`);
      }
    }
    expect(met).toEqual([]);
  });

  it('6. every suite that gives the app a port has it from ports.mjs', () => {
    const suites = code().filter(({ file, text }) => /\.spec\.ts$/.test(file) && /DOROTHY_API_PORT/.test(text));
    expect(suites.length).toBeGreaterThan(100);
    // A port asked of the system (`listen(0)`) belongs to nobody else: packaged-hardening.spec.ts.
    const outside = suites.filter(({ text }) => !/apiPort\(/.test(text) && !/listen\(0\b/.test(text)).map(s => s.file);
    expect(outside).toEqual([]);
  });
});
