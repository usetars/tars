import { host } from '../host/host';
import { agentStatusEmitter } from '../services/agent-events';
import { allChats, chatsWorking, runnerOf } from '../services/chat-runners';
import type { Chat } from '../services/chats';
import { startMessageSearchRuntime, type MessageSearchRuntime, type MessageSearchRuntimeDeps } from '../services/message-search-runtime';
import { messageSearchSecrets } from '../services/message-search-secrets';
import type { AgentStatus } from '../types';

/**
 * The window's channel for searching the chats' messages (3.0.0): `search:messages`,
 * over services/message-search-runtime.ts. It takes `{ query, limit }` and
 * answers `{ available, filling, hits }`: each hit names its chat, item,
 * speaker and a short excerpt with the marks of the query's words. No screen
 * calls it yet (#1066 will).
 *
 * The index follows the chats once after the start, when Tars is at rest,
 * then after a chat's turn ends (services/agent-events.ts) and when a chat is
 * deleted (handlers/chat-handlers.ts). Nothing of the index is ever handed to
 * an agent, and nothing here logs a query, a message or a path.
 */

export const MESSAGE_SEARCH_CHANNELS = ['search:messages'] as const;

export interface MessageSearchHandlerDeps {
  nameOf: (agentId: string) => string | undefined;
  /** Test seams: the chats' records and the index file. */
  chats?: () => Chat[];
  runnerOf?: (chat: Chat) => AgentStatus | undefined;
  busy?: () => boolean;
  scrub?: MessageSearchRuntimeDeps['scrub'];
  dbFile?: string;
  homeDir?: string;
  sliceMs?: number;
  startDelayMs?: number;
  debounceMs?: number;
}

const argsOf = (raw: unknown): Record<string, unknown> =>
  (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {});

export function registerMessageSearchHandlers(deps: MessageSearchHandlerDeps): MessageSearchRuntime {
  const chats = deps.chats ?? allChats;
  const runtime = startMessageSearchRuntime({
    chats,
    runnerOf: deps.runnerOf ?? runnerOf,
    nameOf: deps.nameOf,
    busy: deps.busy ?? (() => chatsWorking() > 0),
    scrub: deps.scrub ?? (() => messageSearchSecrets(chats().map((chat) => chat.projectPath))),
    dbFile: deps.dbFile,
    homeDir: deps.homeDir,
    sliceMs: deps.sliceMs,
    startDelayMs: deps.startDelayMs,
    debounceMs: deps.debounceMs,
    onFleetChange: (listener) => {
      agentStatusEmitter.on('fleet-change', listener);
      return () => { agentStatusEmitter.off('fleet-change', listener); };
    },
  });
  host().handle('search:messages', (_event, raw: unknown) => {
    const args = argsOf(raw);
    return runtime.search(args.query, args.limit);
  });
  runtime.start();
  return runtime;
}
