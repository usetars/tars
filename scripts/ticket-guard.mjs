#!/usr/bin/env node
/**
 * The ticket tools' guard (BAC-1129): .claude/settings.json runs it before each call of a Linear or GitHub MCP tool,
 * which never goes through gh. A call that would write a private name, a path of this machine or a session link
 * (public-text.mjs) is refused, by the field and the line, never the words. A call that only reads is let through.
 *
 * With `--text <file>`, it reads a text saved in a file by the same rules, for a CLI that runs no such hook.
 *
 * With `--session`, run as a session starts, it puts scripts/guarded-bin first on the PATH of that session's shell, so
 * that `gh` there is scripts/gh-guarded.mjs. Behind it, beside the session's own file, stands a `gh` that says there is
 * no guard and sends nothing: the one found once the branch has changed for one without that folder.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { namesFor, publishedReader, strings } from './public-text.mjs';

/** A tool that publishes nothing, by the first word of its own name, or a last `_read`: SearchEntities, list_issues. */
const READS = /^(?:[Gg]et|[Ll]ist|[Ss]earch|[Rr]etrieve|[Rr]ead|[Qq]uery|[Dd]escribe|[Aa]ggregate|[Vv]iew|[Ee]xtract|[Cc]heck|[Ss]uggest)(?=[A-Z_]|$)|_read$/;

if (process.argv.includes('--session')) {
  const file = process.env.CLAUDE_ENV_FILE;
  const quoted = folder => `'${folder.replace(/^([A-Za-z]):/, '/$1').replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
  try {
    if (!file) throw new Error('no file to write the PATH in');
    // Named as the other, so that the guarded gh does not take it for the real one.
    const without = join(dirname(file), 'guarded-bin');
    if (!existsSync(without)) mkdirSync(without);
    writeFileSync(join(without, 'gh'), `#!/bin/sh
echo 'gh: NOT SENT. There is no guard in this branch (scripts/guarded-bin). To publish, use a checkout that has it. To read only, run gh by its own path (which -a gh).' >&2
exit 1
`, { mode: 0o755 });
    appendFileSync(file, `export PATH=${quoted(fileURLToPath(new URL('guarded-bin', import.meta.url)))}:${quoted(without)}:"$PATH"\n`);
  } catch {
    console.log('`gh` is not guarded in this shell: publish with `node scripts/gh-guarded.mjs`.');
  }
  process.exit(0);
}

/** Exit 2 refuses the call and gives Claude these words. */
function refuse(lines) {
  console.error('NOT SENT. This text would publish what stays on this machine.');
  for (const line of lines) console.error(`  ${line}`);
  console.error('Write "the maintainer" for a person, /Users/demo for a home, and leave the session link out.');
  process.exit(2);
}

/** What is about to be published: the text of a file, or every string of a tool's input. */
function given() {
  const at = process.argv.indexOf('--text');
  if (at >= 0) return [{ text: readFileSync(process.argv[at + 1] ?? '', 'utf8') }];
  const { tool_name: tool, tool_input: input } = JSON.parse(readFileSync(0, 'utf8'));
  return READS.test(tool.split('__').at(-1)) ? [] : [...strings(input)];
}

try {
  const texts = given();
  if (!texts.length) process.exit(0);
  const entries = namesFor();
  if (!entries) console.error('Names NOT CHECKED in this text: no private list on this machine (TARS_NO_PRIVATE_LIST=1).');
  const read = publishedReader({ entries });
  const problems = texts.flatMap(({ name, text }) => read(text).map(({ what, line }) => `${what}, line ${line}${name && !read(name).length ? ` of ${name}` : ''}`));
  if (problems.length) refuse([...new Set(problems)]);
} catch (err) {
  refuse([err.code || err instanceof SyntaxError || err instanceof TypeError ? 'the text could not be read' : err.message]);
}
