import * as path from 'path';
import { pathToFileURL } from 'url';
import { getHooksPath, hooksPathFor } from '../utils/hooks-path';

/** A plugin Tars ships in its hooks folder, as OpenCode and Kilo name one in their configuration: a file URL. */
export function bundledPlugin(...file: string[]): string {
  let hooks: string;
  try {
    hooks = getHooksPath();
  } catch {
    // Unit tests build an environment outside Electron, where app.getAppPath is absent.
    hooks = hooksPathFor(process.cwd());
  }
  return pathToFileURL(path.join(hooks, ...file)).href;
}
