import * as fs from 'fs';
import * as path from 'path';
import { parse as parseToml } from 'smol-toml';
import { readRegularText } from './regular-file';

export const CODEX_DOC_NAMES = 'project_doc_fallback_filenames';
export const CODEX_DOC_BYTES = 'project_doc_max_bytes';

/**
 * What the configs codex reads for a session in `cwd` say of a project's instruction files, the last one that says it
 * winning, as codex takes them: the machine's, the user's, then the project's own from the repository's root down to
 * `cwd`. Null when one is there and Tars cannot read it.
 */
export function codexDocSettings(codexHomeDir: string, cwd: string | undefined): { names: string[]; bytes: boolean } | null {
  const inProject: string[] = [];
  for (let d = cwd; d; d = path.dirname(d)) {
    inProject.unshift(path.join(d, '.codex'));
    if (fs.existsSync(path.join(d, '.git'))) break;
    // No repository above: codex reads the session's own folder alone.
    if (path.dirname(d) === d) { inProject.splice(0, inProject.length - 1); break; }
  }
  const said = { names: [] as string[], bytes: false };
  for (const dir of [...(process.platform === 'win32' ? [] : ['/etc/codex']), codexHomeDir, ...inProject]) {
    try {
      const text = readRegularText(path.join(dir, 'config.toml'));
      if (text === null) continue;
      const config = parseToml(text);
      const names = config[CODEX_DOC_NAMES];
      if (Array.isArray(names)) said.names = names.filter((n): n is string => typeof n === 'string' && n.length > 0);
      if (config[CODEX_DOC_BYTES] !== undefined) said.bytes = true;
    } catch {
      return null;
    }
  }
  return said;
}

/**
 * The names an agent's codex reads a project's rules under, after AGENTS.md, one file per folder: the user's own, then
 * CLAUDE.md, or a project whose rules are in a CLAUDE.md alone gives codex none of them (BAC-1071; measured on 0.178.0).
 * Null when a config cannot be read: codex then keeps its own.
 */
export function codexInstructionNames(codexHomeDir: string, cwd: string | undefined): string[] | null {
  const said = codexDocSettings(codexHomeDir, cwd);
  return said && (said.names.includes('CLAUDE.md') ? said.names : [...said.names, 'CLAUDE.md']);
}
