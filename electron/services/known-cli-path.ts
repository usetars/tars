import * as fs from 'fs';
import * as path from 'path';
import type { AppSettings, CLIPaths } from '../types';
import { getProvider } from '../providers';
import { detectCLIPathsCached } from '../handlers/cli-paths-handlers';

/**
 * The CLIs an agent may name as another agent's, over the API (create_agent, update_agent): those Tars knows for its
 * provider, the one the user set in Settings (CLI paths) and the one Tars detected on this computer. The owner's
 * decision of 17/12, about 13:00, on the Audit's row 7 (its report of 17/12, point 7; audit-857 M1 in
 * SECURITY.md): a `cliPath` was taken when absolute and executable, so an orchestrator could put any program in a
 * worker's place, a script that drops Tars's mode flag among them. Any other program is set by the user, in the
 * window (agent:update), which this does not touch.
 */

export type CliPathsDetector = (saved: Partial<CLIPaths> | undefined) => Promise<Partial<CLIPaths>>;

/** A path as the file system resolves it, links followed; the path itself when it cannot be read. */
function canonical(p: string): string {
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    real = path.resolve(p);
  }
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

const absolute = (p: string): boolean => !!p && path.isAbsolute(p);

/** The CLI paths Tars knows for `provider`: Settings' first, then the detected one; each absolute, each once. */
export async function knownCliPaths(provider: string, settings: AppSettings, detect: CliPathsDetector = detectCLIPathsCached): Promise<string[]> {
  const cli = getProvider(provider as Parameters<typeof getProvider>[0]);
  const known = [cli.resolveBinaryPath(settings)];
  try {
    const found = await detect(settings.cliPaths);
    known.push(cli.resolveBinaryPath({ ...settings, cliPaths: { ...(settings.cliPaths ?? {}), ...found } as CLIPaths }));
  } catch {
    // A detection that failed finds nothing: Settings' alone are known.
  }
  return [...new Set(known.filter(absolute))];
}

/**
 * Why `cliPath` may not be named for an agent on `provider` over the API, or null when it is a CLI Tars knows for it.
 * Read after cliPathProblem (platform/cli-path.ts), which says whether it is a CLI at all.
 */
export async function knownCliPathRefusal(cliPath: string, provider: string, settings: AppSettings, detect: CliPathsDetector = detectCLIPathsCached): Promise<string | null> {
  const known = await knownCliPaths(provider, settings, detect);
  const asked = canonical(cliPath);
  if (known.some(p => canonical(p) === asked)) return null;
  const cli = getProvider(provider as Parameters<typeof getProvider>[0]);
  const which = known.length > 0
    ? `the one Tars knows for ${cli.displayName} on this computer: ${known.join(' or ')}`
    : `the one Tars knows for ${cli.displayName} on this computer, and it knows none: no ${cli.binaryName} was found, and none is set in Settings, CLI paths`;
  return `cliPath: ${cliPath} is not a CLI Tars knows for ${cli.displayName}. Over the API, an agent's CLI path may only be ${which}. `
    + 'Any other program is set for an agent by the user, in the Agents page of Tars. Nothing was changed.';
}
