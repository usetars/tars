import { host } from '../host/host';
import { detectShells } from '../platform/shell-choices';

/**
 * `desktop:detectShells`: the shells Settings > Terminal offers, and the one a terminal gets with no setting. Null on
 * darwin and linux. The title bar's colours are the window's own (host/desktop-requests.ts).
 */
export function registerDesktopShellHandlers(deps: { platform?: NodeJS.Platform } = {}): void {
  const platform = deps.platform ?? process.platform;
  host().handle('desktop:detectShells', () => detectShells({ platform }));
}
