import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

/**
 * Only what a person types, and the wheel over a terminal, goes into an agent's terminal as keys (agent:input): those
 * go in at once, a question open or not. A line the window makes itself goes by agent:line, which waits for a question
 * to be answered. This reads the window's source, so that it holds for the next gesture as for today's, and for every
 * CLI, one whose question Tars cannot see included.
 *
 * Why the source and not a refusal in agent:input: there, a line the window made and a line a person pasted into a
 * program that asked for no bracketed paste are the same characters, so a refusal would hold back a person's own.
 *
 * How it can fail, written before the code:
 * 1. the window hands agent.sendInput, or pty.write (a terminal by its id), anything but what xterm gave it for a key,
 *    a paste or the wheel, unchanged: a text of its own, or a person's with something added;
 * 2. it does so by a way round: sendInput under another name, the channel by its own name, the function that sends the
 *    keys of a terminal (typeKeys) called with a text, or the text pasted into the terminal by xterm's own paste;
 * 3. the main process writes a text of its own as a person's keys (writeHumanInput), or another channel does;
 * 4. the reading sees nothing, and passes for that: it names each place it allowed, and each way round is shown to it.
 */

const repo = process.cwd();

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return ['node_modules', 'dist'].includes(entry.name) ? [] : sources(file);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [file] : [];
  });
}

type Fn = ts.ArrowFunction | ts.FunctionExpression;
const isFn = (node: ts.Node): node is Fn => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/** The name a call is made by, or a property is read by: `term.onData(…)` is `onData`. */
function nameOf(expression: ts.Expression): string {
  if (ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)) return nameOf(expression.expression);
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return ts.isIdentifier(expression) ? expression.text : '';
}

/** The function `node` is written in, and what that function is given to: the name of the call, or of the constant. */
function writtenIn(node: ts.Node): { fn?: Fn; givenTo: string } {
  let at: ts.Node | undefined = node.parent;
  while (at && !isFn(at)) {
    if (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) return { givenTo: '' };
    at = at.parent;
  }
  if (!at) return { givenTo: '' };
  const { parent } = at;
  if (ts.isCallExpression(parent) && parent.arguments.includes(at as Fn)) return { fn: at as Fn, givenTo: nameOf(parent.expression) };
  if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return { fn: at as Fn, givenTo: parent.name.text };
  return { fn: at as Fn, givenTo: '' };
}

/** Whether `value` is what `fn` was given, unchanged, or that without the terminal's own replies. */
function isWhatItWasGiven(value: ts.Expression | undefined, fn: Fn | undefined): boolean {
  const given = fn?.parameters[0]?.name;
  if (!value || !ts.isIdentifier(value) || !fn || !given || !ts.isIdentifier(given)) return false;
  if (value.text === given.text) return true;
  let stripped = false;
  const look = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === value.text) {
      const from = node.initializer;
      stripped = !!from && ts.isCallExpression(from) && nameOf(from.expression) === 'stripTerminalReplies'
        && from.arguments.length === 1 && ts.isIdentifier(from.arguments[0]) && from.arguments[0].text === given.text;
    }
    ts.forEachChild(node, look);
  };
  look(fn.body);
  return stripped;
}

/** The value of `name` in the object a call is given. */
function field(call: ts.CallExpression, name: string): ts.Expression | undefined {
  const [given] = call.arguments;
  if (!given || !ts.isObjectLiteralExpression(given)) return undefined;
  for (const p of given.properties) {
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name;
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === name) return p.initializer;
  }
  return undefined;
}

/** The call `name` is the callee of, past `!` and parentheses; undefined when it is only named. */
function callOf(name: ts.Node): ts.CallExpression | undefined {
  let at = name.parent;
  while (ts.isPropertyAccessExpression(at) && at.name === name || ts.isNonNullExpression(at) || ts.isParenthesizedExpression(at)) {
    const { parent } = at;
    if (ts.isCallExpression(parent) && parent.expression === at) return parent;
    at = parent;
  }
  return ts.isCallExpression(at) && at.expression === name ? at : undefined;
}

/** Whether a name is only asked for its presence: `if (api?.sendInput)`, `api?.sendInput ? … : …`. */
function onlyAsked(name: ts.Node): boolean {
  let at: ts.Node = name;
  while (ts.isPropertyAccessExpression(at.parent) && at.parent.name === at
    || ts.isBinaryExpression(at.parent) && at.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) at = at.parent;
  const { parent } = at;
  return ts.isIfStatement(parent) && parent.expression === at || ts.isConditionalExpression(parent) && parent.condition === at;
}

/** What gives the window a person's keys and pastes, and the wheel's reports (src/lib/terminal.ts). */
const KEYS = ['onData', 'attachShiftEnterHandler'];
const TO_AN_AGENT = ['keySender', 'passWheelToProgram'];

/** What one file of the window sends as keys: the places allowed, and what is not. */
function read(file: string, text: string): { allowed: string[]; refused: string[] } {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const allowed: string[] = [];
  const refused: string[] = [];
  const no = (node: ts.Node, why: string) => {
    refused.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1} ${why}: ${node.getText(source).slice(0, 90)}`);
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) && ['sendInput', 'agent:input', 'typeKeys'].includes(node.text)) no(node, 'the keys by their name');
    if (ts.isIdentifier(node) && node.text === 'sendInput') {
      const call = callOf(node);
      const { fn, givenTo } = writtenIn(node);
      if (!call) { if (!onlyAsked(node)) no(node.parent, 'the keys under another name'); }
      else if (!TO_AN_AGENT.includes(givenTo) || !isWhatItWasGiven(field(call, 'input'), fn)) no(call, 'not a key, nor the wheel');
      else allowed.push(`${file} ${givenTo}`);
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'write' && nameOf(node.expression) === 'pty') {
      const call = callOf(node.name);
      const { fn, givenTo } = writtenIn(node);
      if (!call) { if (!onlyAsked(node.name)) no(node, 'a terminal under another name'); }
      else if (![...KEYS, 'passWheelToProgram'].includes(givenTo) || !isWhatItWasGiven(field(call, 'data'), fn)) no(call, 'not a key, nor the wheel');
      else allowed.push(`${file} pty.write ${givenTo}`);
    }
    if (ts.isCallExpression(node)) {
      const called = nameOf(node.expression);
      if (called === 'keySender') {
        const held = node.parent;
        const as = ts.isVariableDeclaration(held) || ts.isPropertyAssignment(held) ? held.name : undefined;
        if (!as || !ts.isIdentifier(as) || as.text !== 'typeKeys') no(node, "a terminal's keys under another name");
      }
      // sendOrBroadcast hands on what it is given, to one panel or to all: read as typeKeys is.
      if (called === 'typeKeys' || called === 'sendOrBroadcast') {
        const { fn, givenTo } = writtenIn(node);
        if (![...KEYS, ...(called === 'typeKeys' ? ['sendOrBroadcast'] : [])].includes(givenTo) || !isWhatItWasGiven(node.arguments[0], fn)) no(node, 'not a key');
      }
      if (ts.isPropertyAccessExpression(node.expression) && ['paste', 'input', 'triggerDataEvent'].includes(called)) no(node, 'typed by xterm for the window');
    }
    if (ts.isIdentifier(node) && node.text === 'typeKeys' && !callOf(node)) {
      const { parent } = node;
      const declared = (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent)) && parent.name === node;
      const toTheKeys = ts.isCallExpression(parent) && nameOf(parent.expression) === 'attachShiftEnterHandler';
      if (!declared && !toTheKeys) no(parent, "a terminal's keys under another name");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { allowed, refused };
}

describe("what goes into an agent's terminal as keys", () => {
  it('1, 2, 4. from the window: the keys and the wheel of its three terminals, and nothing else', () => {
    const files = sources(path.join(repo, 'src'));
    const all = files.map((file) => read(path.relative(repo, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8')));
    expect(all.flatMap((f) => f.refused)).toEqual([]);
    expect(all.flatMap((f) => f.allowed).sort()).toEqual([
      'src/components/AgentWorld/useAgentDialogTerminal.ts keySender',
      'src/components/AgentWorld/useAgentDialogTerminal.ts passWheelToProgram',
      // The terminals that are no agent's: an installer's, and the shell beside an agent.
      'src/components/AgentWorld/useQuickTerminal.ts pty.write attachShiftEnterHandler',
      'src/components/AgentWorld/useQuickTerminal.ts pty.write onData',
      'src/components/AgentWorld/useQuickTerminal.ts pty.write passWheelToProgram',
      'src/components/Terminal.tsx pty.write onData',
      'src/components/TerminalsView/hooks/useMultiTerminal.ts keySender',
      'src/components/TerminalsView/hooks/useMultiTerminal.ts passWheelToProgram',
      'src/components/TrayPanel/useTrayTerminal.ts keySender',
      'src/components/TrayPanel/useTrayTerminal.ts passWheelToProgram',
    ]);
  });

  it.each([
    ['a line of its own', 'async () => { await window.electronAPI.agent.sendInput({ id, input: `/add-dir ${folder}\\r` }); }'],
    ['a line of its own, for a key', "keySender(term, input => api.agent.sendInput({ id, input: 'yes\\r' }))"],
    ["a person's keys with something added", 'keySender(term, input => api.agent.sendInput({ id, input: input + "\\r" }))'],
    ['a text handed to a function', 'const send = (input: string) => api!.agent!.sendInput({ id, input });'],
    ['sendInput under another name', 'const send = window.electronAPI.agent.sendInput;'],
    ['sendInput taken out of its object', 'const { sendInput } = window.electronAPI.agent;'],
    ['sendInput by its name in brackets', "api.agent['sendInput']({ id, input: line });"],
    ['a line in a terminal by its id', 'api.pty.write({ id: agent.ptyId, data: line });'],
    ["a line by a terminal's keys", "entry.typeKeys('continue\\r');"],
    ["a line to every terminal's keys", "const go = () => sendOrBroadcast('continue\\r');"],
    ["a terminal's keys under another name", 'const type = keySender(term, input => api.agent.sendInput({ id, input }));'],
    ['a line pasted by xterm', 'term.paste(line);'],
  ])('2, 4. is refused, and named: %s', (_what, text) => {
    expect(read('gesture.ts', text).refused).not.toEqual([]);
  });

  it('3. from the main process: what the window sent on agent:input, and nothing else', () => {
    const calls: string[] = [];
    const channels: string[] = [];
    for (const file of sources(path.join(repo, 'electron'))) {
      const name = path.relative(repo, file).split(path.sep).join('/');
      const source = ts.createSourceFile(name, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && nameOf(node.expression) === 'writeHumanInput') {
          const { fn, givenTo } = writtenIn(node);
          const handler = fn?.parent;
          const channel = handler && ts.isCallExpression(handler) && ts.isStringLiteralLike(handler.arguments[0]) ? handler.arguments[0].text : givenTo;
          calls.push(`${name} ${channel} ${node.arguments[1]?.getText(source)}`);
        }
        if (ts.isStringLiteralLike(node) && node.text === 'agent:input') channels.push(name);
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(calls.sort()).toEqual([
      // The keys it held while an answer was typed, given back in order (holdForAnswer).
      'electron/core/pty-manager.ts  data',
      'electron/handlers/ipc-handlers.ts agent:input input',
    ]);
    expect(channels.sort()).toEqual(['electron/handlers/ipc-handlers.ts', 'electron/preload.ts']);
  });
});
