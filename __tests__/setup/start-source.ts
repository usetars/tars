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

/** `text` with each call replaced by the body it stands for; each is made once, on a line of its own. */
function inlined(text: string, calls: readonly (readonly [RegExp, string])[]): string {
  return calls.reduce((out, [line, body]) => {
    if (out.match(new RegExp(line, 'gm'))?.length !== 1) throw new Error(`main.ts does not make this call once, on a line of its own: ${line}`);
    return out.replace(line, () => body);
  }, text);
}

/**
 * The app's start as it runs, for a test that reads its order in the text: main.ts, with the three calls it makes to the
 * engine (host/engine.ts, 3.0.0) replaced by what they do, then the engine's helpers and its end. main.ts starts the
 * application when imported, so no test runs it; host/engine-start.test.ts runs the engine's half.
 */
export function startSource(): string {
  const engine = read('host/engine.ts');
  const open = bodyOf(engine, 'openEngine');
  const prepare = bodyOf(engine, 'prepareEngine');
  const start = bodyOf(engine, 'startEngine');
  const main = inlined(read('main.ts'), [
    [/^openEngine\([^\n]*\);\n/m, open.body.replace(/^ {2}/gm, '')],
    [/^ {2}const prepared = await prepareEngine\(\);\n/m, prepare.body],
    [/^ {2}await startEngine\(prepared\);\n/m, start.body],
  ]);
  const helpers = [open, prepare, start].reduce((text, { whole }) => text.replace(whole, ''), engine).replace(/^import [^;]*;\n/gm, '');
  return `${main}\n${helpers}`;
}

/**
 * The app's quit as it runs, the same way: main.ts's before-quit handler, with the engine's end (endEngine, then
 * closeEngine in the second pass) in place of the calls. host/engine-end.test.ts runs both halves.
 */
export function quitSource(): string {
  const engine = read('host/engine.ts');
  const main = read('main.ts');
  const from = main.indexOf("app.on('before-quit'");
  const to = main.indexOf('\n});\n', from);
  if (from < 0 || to < 0) throw new Error('main.ts has no before-quit handler');
  return inlined(main.slice(from, to + 5), [
    [/^ {4}void endEngine\(\)\n/m, `    void (async () => {\n${bodyOf(engine, 'endEngine').body.replace(/^(?=.)/gm, '    ')}    })()\n`],
    [/^ {2}closeEngine\(\);\n/m, bodyOf(engine, 'closeEngine').body],
  ]);
}
