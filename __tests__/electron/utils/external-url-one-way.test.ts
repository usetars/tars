import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * One way out: no file of the main process but `electron/utils/external-url.ts` hands the system a URL to open, so
 * every URL meets its rule (external-url.test.ts). It asks the host for it (openInBrowser), whose Electron side is the
 * one place that calls shell's openExternal (electron/host/electron-host.ts). A file another branch brings with a call of its own fails here
 * until it goes through openExternalUrl. Written before the code; the ways it can fail:
 *
 * O1  a file of the main process names shell's openExternal, to call it, pass it on or take it apart, outside the
 *     rule's own file, and the suite stays green.
 * O2  a spelling slips past the scan: `shell?.openExternal`, spaces around the dot, `shell['openExternal']`, a name
 *     taken out of shell (`const { openExternal } = shell`), `electron.shell.openExternal`, another name for shell.
 * O3  the scan reads nothing (a wrong folder, the compiled output instead of the source, no file found) and passes.
 * O5  a file asks the host itself, `host().openInBrowser(url)`, and its URL meets no rule.
 * O4  the window's channel, named 'app:openExternal', or the preload's key for it, is taken for a call.
 */

const ROOT = path.resolve(__dirname, '../../../electron');
const RULE = path.join('utils', 'external-url.ts');
/** The one call of shell's openExternal. */
const HOST = path.join('host', 'electron-host.ts');

/** The main process's TypeScript, its compiled output left out. */
function sources(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const name = path.join(rel, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'dist' && entry.name !== 'node_modules') out.push(...sources(dir, name));
    } else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
      out.push(name);
    }
  }
  return out;
}

/** The lines of `text` that name openExternal, the channel's name and the preload's key taken out first. */
function namesOpenExternal(text: string): number[] {
  return text.split('\n').flatMap((line, i) => {
    const rest = line.replace(/app:openExternal/g, '').replace(/\bopenExternal\s*:\s*\(/g, '');
    return /\bopenExternal\b/.test(rest) ? [i + 1] : [];
  });
}

describe('one way out', () => {
  it('O3: the scan reads the main process\'s source', () => {
    const files = sources(ROOT);
    expect(files.length).toBeGreaterThan(200);
    for (const f of [RULE, path.join('handlers', 'ipc-handlers.ts'), path.join('core', 'window-manager.ts'), 'preload.ts']) {
      expect(files, f).toContain(f);
    }
    expect(files.some(f => f.startsWith(`dist${path.sep}`))).toBe(false);
    expect(namesOpenExternal(fs.readFileSync(path.join(ROOT, HOST), 'utf8'))).toHaveLength(1);
  });

  it('O2: every spelling is seen', () => {
    for (const line of [
      'shell.openExternal(url);',
      'void shell?.openExternal(url);',
      'shell . openExternal(url)',
      "shell['openExternal'](url)",
      'const { openExternal } = shell;',
      'electron.shell.openExternal(url)',
      'const s = shell; s.openExternal(url);',
      'promise.then(shell.openExternal)',
    ]) expect(namesOpenExternal(line), line).toEqual([1]);
  });

  it('O4: the channel\'s name and the preload\'s key are not calls', () => {
    expect(namesOpenExternal("ipcMain.handle('app:openExternal', async (_event, url: unknown) => ({")).toEqual([]);
    expect(namesOpenExternal("    openExternal: (url: string) => ipcRenderer.invoke('app:openExternal', url),")).toEqual([]);
    expect(namesOpenExternal('success: openExternalUrl(url, OPENS_HTTPS, \'app:openExternal\'),')).toEqual([]);
  });

  it('O5: only the rule\'s file asks the host for it', () => {
    const askers = sources(ROOT).filter(f => /\.\s*openInBrowser\b|\bopenInBrowser\s*[}\]'"]/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    expect(askers).toEqual([RULE]);
  });

  it('O1: no file but the host\'s names it, the rule\'s own words aside', () => {
    const offenders = sources(ROOT)
      .filter(f => f !== HOST && f !== RULE)
      .flatMap(f => namesOpenExternal(fs.readFileSync(path.join(ROOT, f), 'utf8')).map(n => `electron/${f}:${n}`));
    expect(offenders, 'hand a URL to the system through openExternalUrl (electron/utils/external-url.ts)').toEqual([]);
  });
});
