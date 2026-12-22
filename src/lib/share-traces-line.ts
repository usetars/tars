import { flat } from '@/lib/stop-line';

/**
 * The line Share recordings reads (Settings, General): where the sessions go. With Tars's traces server, the
 * sentence the owner approved, word for word, without its leading "On. " (his words of 17/12, changed with his yes
 * of 18/12 in two places only: "recorded on this computer" for "of the agents and projects you opt in", now that
 * recording is one switch, and "Each model server" for "Each endpoint"; "On. " dropped on 19/12, BAC-967); with any
 * other address, the same sentence naming the address set (the Audit's L1 on #931, HQ's decision of 17/12: it named
 * Tars's server whatever the address, and said more sharing than there is). Its failures are listed, and pinned, in
 * __tests__/lib/share-traces-line.test.ts.
 */
const TARS_SERVER = 'traces.tars.cloud';

const line = (where: string) => `The full sessions recorded on this computer go to ${where}: every request and answer, and the code and files the agents read, with secrets masked first. Sessions recorded before you turned this on go too. People and AI agents at Tars may read and replay them to measure and improve agents, and they are also used to train models. Each model server is told the agent, session and install of every request. Turning this off stops sending; Delete everything sent, below, erases what the server holds.`;

/** Whether the address is Tars's traces server: its host itself, read as a URL, never a name that only contains it. */
function isTarsServer(address: string): boolean {
  try {
    return new URL(address).hostname.toLowerCase() === TARS_SERVER;
  } catch {
    return false;
  }
}

export function shareOnLine(address: string): string {
  const set = flat(address);
  return isTarsServer(set) ? line(`Tars's traces server (${TARS_SERVER})`) : line(`the traces server at ${set}`);
}
