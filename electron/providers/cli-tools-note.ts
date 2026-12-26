import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { bundledMcpServers } from '../services/hermes-relay-switch';
import { sharedFileLeft } from '../utils/shared-file';
import { codexHome } from './codex-cli';
import { grokHome } from './grok-home';

/** The CLIs that read Tars's servers from a file of the person's, in what it is written, and Tars's hooks if there too. */
const CLIS: Record<string, { name: string; file: () => string; language: string; hook?: string }> = {
  gemini: { name: 'Gemini', file: () => path.join(os.homedir(), '.gemini', 'settings.json'), language: 'strict JSON (a comment, an extra comma or a cut file)', hook: 'gemini/user-prompt-submit' },
  codex: { name: 'Codex', file: () => path.join(codexHome(), 'config.toml'), language: 'TOML' },
  grok: { name: 'Grok', file: () => path.join(grokHome(), 'config.toml'), language: 'TOML' },
};

/**
 * What the agent's terminal says when Tars left its CLI's file as it was (utils/shared-file.ts) and the file has not
 * got Tars's lines: what the agent goes without, and why. Looked for in the text, since the file may not parse, and one
 * that already holds them (gemini reads comments) lacks nothing.
 */
export function withoutToolsNote(binaryName: string): string | undefined {
  const cli = CLIS[binaryName];
  const why = cli && sharedFileLeft(cli.file());
  if (!why) return undefined;
  const file = cli.file();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
  }
  const tools = text.includes(bundledMcpServers()[0]);
  const heard = !cli.hook || text.includes(cli.hook);
  if (tools && heard) return undefined;
  const lacks = tools ? `Tars cannot see when this ${cli.name} agent works`
    : `This ${cli.name} agent starts without Tars's tools${heard ? '' : ', and Tars cannot see when it works'}`;
  const reason = why === 'unreadable' || why === 'refused' ? `Tars could not read ${file} as ${cli.language}`
    : why === 'busy' ? `another program kept changing ${file}`
      : `Tars could not copy or write ${file} (${why})`;
  return `[Tars] ${lacks}: ${reason}, and left it as it is. Once that is mended, start Tars again.`;
}
