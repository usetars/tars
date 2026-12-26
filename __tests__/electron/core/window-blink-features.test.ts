import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('electron', () => ({
  app: { isPackaged: true, getAppPath: () => '/mock/app/path', getPath: () => '/mock' },
  BrowserWindow: vi.fn(),
  Notification: vi.fn(),
  ipcMain: { handle: vi.fn() },
  protocol: { handle: vi.fn(), registerSchemesAsPrivileged: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

import { WINDOW_DISABLED_BLINK_FEATURES } from '../../../electron/core/window-manager';

/**
 * XSLT is not used by Tars, it is off in every window it opens (electron/core/window-manager.ts and
 * electron/core/tray-panel-manager.ts). Electron hands webPreferences.disableBlinkFeatures to each renderer
 * process; a misspelled feature name is ignored without an error, which is why e2e/window-blink-features.spec.ts
 * checks the effect and this check watches every window Tars creates.
 *
 * How it can fail, written before the code:
 * B1. A window Tars creates (new BrowserWindow, WebContentsView or BrowserView under electron/) does not pass
 *     disableBlinkFeatures: WINDOW_DISABLED_BLINK_FEATURES in its webPreferences.
 * B2. WINDOW_DISABLED_BLINK_FEATURES does not name XSLT: a wrong name turns nothing off and gives no error.
 */

describe('B1, B2. every window turns off the Blink features Tars does not use', () => {
  it('B2. the shared setting names XSLT', () => {
    expect(WINDOW_DISABLED_BLINK_FEATURES.split(',').map((feature) => feature.trim())).toContain('XSLT');
  });

  it('B1. each new BrowserWindow, WebContentsView and BrowserView under electron/ sets disableBlinkFeatures', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'dist' || entry.name === 'node_modules') continue;
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (p.endsWith('.ts')) files.push(p);
      }
    };
    walk(path.resolve('electron'));
    const windows: Array<{ file: string; ok: boolean }> = [];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      for (const match of src.matchAll(/new (BrowserWindow|WebContentsView|BrowserView)\(/g)) {
        const at = match.index ?? 0;
        // The options object of this call: up to its closing `});`.
        const body = src.slice(at, src.indexOf('});', at) + 3);
        windows.push({
          file: `${path.relative(process.cwd(), file)} (${match[1]})`,
          ok: /webPreferences:\s*\{[^}]*disableBlinkFeatures:\s*WINDOW_DISABLED_BLINK_FEATURES/s.test(body),
        });
      }
    }
    expect(windows.length).toBeGreaterThanOrEqual(2);
    expect(windows.filter((w) => !w.ok)).toEqual([]);
  });
});
