import * as os from 'os';
import * as path from 'path';

/**
 * grok's own folder: its configuration, its sign-in, its hooks and its sessions (grok 2.0.21). `$GROK_HOME` when it
 * names one, else `~/.grok` (its docs, 05-configuration.md:878, 17-sessions.md:18); an empty value names none.
 *
 * Read at each call, never kept: grok, started with Tars's environment, reads the folder of that moment, and Tars must
 * write where grok reads. A test Tars runs on a home of its own beside the owner's, whose `~/.grok` holds his sign-in
 * (scripts/sandbox.sh): a folder taken once at import and kept could be another home's.
 */
export function grokHome(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return env.GROK_HOME ? env.GROK_HOME : path.join(home, '.grok');
}
