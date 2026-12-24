import { cliName } from './clis';

/**
 * What is said to follow a project whose folder was moved (8.35, 8.37, 8.42 and 8.43 of design/b/projects.pen). Conversations are
 * named only for the CLIs they were seen on: one resumed from the new folder, by the CLI itself.
 */

/**
 * Those CLIs, by their ids in clis.ts. One is added with the run that showed it
 * (e2e/locate-the-folder-real-clis.live.spec.ts), and none by reading how it keeps them.
 */
export const RESUMED_FROM_A_NEW_FOLDER: readonly string[] = [];

interface Followers {
  agents: number;
  /** The CLIs its agents run on. */
  programs: readonly string[];
}

const listed = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`);
const things = ({ agents, programs }: Followers, seenOn: readonly string[], rest: string[]) =>
  listed([...(agents ? ['agents'] : []), ...(programs.length && programs.every(id => seenOn.includes(id)) ? ['conversations'] : []), ...rest]);

/** The conversations that may not follow: the project's (8.43), or those of some of its CLIs, named (8.42). None: null. */
export function mayStartOver({ programs }: Followers, seenOn = RESUMED_FROM_A_NEW_FOLDER): string | null {
  const others = programs.filter(id => !seenOn.includes(id));
  if (!others.length) return null;
  return others.length === programs.length ? 'Its conversations may start over.' : `Conversations of ${listed(others.map(cliName))} may start over.`;
}

/** Before: what will follow, then the conversations that may not. */
export function willFollow(project: Followers, seenOn = RESUMED_FROM_A_NEW_FOLDER): string[] {
  const over = mayStartOver(project, seenOn);
  return [`Its ${things(project, seenOn, ['memory', 'tasks', 'MCP servers'])} will follow.`, ...(over ? [over] : [])];
}

/** After. */
export const followed = (project: Followers, seenOn = RESUMED_FROM_A_NEW_FOLDER): string => `Its ${things(project, seenOn, ['memory'])} followed.`;
