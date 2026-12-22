import * as os from 'os';
import * as path from 'path';

/**
 * The variables from which grok takes a sign-in before its own file ($GROK_HOME/auth.json): a token, a Cursor login,
 * an xAI key of its own name, a command that hands it one (the Audit's note on test-2.0.8/grok/connexion.sh). Inherited
 * from the shell that started Tars, any of them runs a grok agent on that account, a test Tars's on the owner's own,
 * whatever its grok home: a grok agent's terminal never carries them (core/agent-pty.ts). The key the user gives a grok
 * agent in Settings (GROK_API_KEY or XAI_API_KEY, services/cli-keys.ts) is theirs, and stays.
 */
export const GROK_FOREIGN_SIGN_IN = ['GROK_AUTH', 'CURSOR_AUTH_TOKEN', 'CURSOR_API_KEY', 'GROK_CODE_XAI_API_KEY', 'GROK_AUTH_PROVIDER_COMMAND'] as const;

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
