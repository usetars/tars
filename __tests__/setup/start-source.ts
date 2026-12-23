import * as fs from 'node:fs';
import * as path from 'node:path';

const ELECTRON = path.resolve(__dirname, '../../electron');
const read = (file: string) => fs.readFileSync(path.join(ELECTRON, file), 'utf8');

/** A function's body in engine.ts, from the line after its opening to its closing brace, at its own indentation. */
function bodyOf(engine: string, name: string): { whole: string; body: string } {
  const found = new RegExp(`^export (?:async )?function ${name}\\([^\\n]*\\{\\n([\\s\\S]*?)^\\}\\n`, 'm').exec(engine);
  if (!found) throw new Error(`host/engine.ts has no ${name}(): start-source.ts reads the start through it`);
  return { whole: found[0], body: found[1] };
}

/**
 * The app's start as it runs, for a test that reads its order in the text: main.ts, with the two calls it makes to the
 * engine (host/engine.ts, 3.0.0) replaced by what they do, then the engine's helpers. main.ts starts the application
 * when imported, so no test runs it; host/engine-start.test.ts runs the engine's half.
 */
export function startSource(): string {
  const engine = read('host/engine.ts');
  const open = bodyOf(engine, 'openEngine');
  const prepare = bodyOf(engine, 'prepareEngine');
  let main = read('main.ts');
  for (const [line, body] of [
    [/^const errorReports = openEngine\([^\n]*\);\n/m, open.body.replace(/^ {2}/gm, '')],
    [/^ {2}const \{[^}\n]*\} = await prepareEngine\(\);\n/m, prepare.body],
  ] as const) {
    if (main.match(new RegExp(line, 'gm'))?.length !== 1) throw new Error(`main.ts does not make this call once, on a line of its own: ${line}`);
    main = main.replace(line, () => body);
  }
  const helpers = engine.replace(open.whole, '').replace(prepare.whole, '').replace(/^import [^;]*;\n/gm, '');
  return `${main}\n${helpers}`;
}
