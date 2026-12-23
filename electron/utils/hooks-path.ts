import * as path from 'path';
import { host } from '../host/host';

/**
 * The bundled hooks folder: `<app>/hooks`, or `app.asar.unpacked/hooks` in a
 * packaged build, where the CLIs can run the files.
 *
 * A leaf module, imported statically by hooks-manager.ts (which configures the
 * CLIs' hooks) and statusline.ts (which points Claude Code's status line at
 * hooks/statusline.mjs on win32). statusline.ts used to require hooks-manager
 * lazily at call time, which pulled the provider registry in behind it and, as
 * a runtime require of a TypeScript path, could not be loaded outside the
 * compiled build at all.
 */
export function getHooksPath(): string {
  return hooksPathFor(host().paths.app);
}

/**
 * `<appPath>/hooks`, the app's own `app.asar` turned into its unpacked folder: worked out on the path's segments, not
 * on its text. Only a segment named exactly `app.asar`, the last one, the app's archive: a folder above it whose name
 * holds `app.asar` (`app.asar.backups`) is left as it is, and a path already in `app.asar.unpacked` is not given the
 * suffix twice (`replace` took the first `app.asar` in the text, QA's H2 and H5 on #902). On Windows both separators
 * are read; `p` names the system's rules, which the tests give for each system.
 */
export function hooksPathFor(appPath: string, p: path.PlatformPath = path): string {
  const { root } = p.parse(appPath);
  const segments = appPath.slice(root.length).split(p.sep === '\\' ? /[\\/]+/ : /\/+/).filter(Boolean);
  const archive = segments.lastIndexOf('app.asar');
  if (archive >= 0) segments[archive] = 'app.asar.unpacked';
  return p.join(root, ...segments, 'hooks');
}
