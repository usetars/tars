/**
 * Why an agent on a model server was not started: the endpoint proxy does not listen on its port, and the agent's token
 * would go to whatever holds it (services/traces-runtime.ts endpointProxyRefusal). An error of its own kind, as
 * NoTerminalLeft and PortNotOurs are, so the agent keeps the reason (core/no-terminal.ts) and the API answers it
 * (core/pty-pool.ts apiAnswerForError). It keeps the name "Error": the window's start is rejected with it, Electron
 * carries it as text, name first, and the window takes away "Error: " alone. Its failures:
 * __tests__/electron/core/endpoint-start-waits.test.ts and endpoint-proxy-refusal.test.ts.
 */
const NOT_READY = ' was not started: your model servers are not ready yet. Try again in a minute.';
const SETTINGS_UNREAD = ' was not started: Tars cannot read its settings yet, and they say which service this agent runs on.';
const NOT_APPROVED = 'The owner has not approved the endpoint "';

/** The words drawn for the Dashboard's line (frame S2sGq). */
export const notReadyWords = (agentName: string): string => `${agentName}${NOT_READY}`;

/** An agent that could go to another service than its own while the settings are unread (services/own-key-route.ts). */
export const settingsUnreadWords = (agentName: string): string => `${agentName}${SETTINGS_UNREAD}`;

/** Whether an agent's `error` is that one, also when a restart says it (core/no-terminal.ts serviceKnownAgain). */
export const isSettingsUnreadReason = (error: string): boolean => error.endsWith(SETTINGS_UNREAD);

/** An endpoint no agent may use before its approval: what the proxy answers, and a refused start. */
export const notApprovedWords = (endpointName: string): string =>
  `${NOT_APPROVED}${endpointName}" at this address yet: Settings, AI providers.`;

export class ModelServersNotReady extends Error {
  readonly code = 'model_servers_not_ready' as const;
}

/** Whether an agent's `error` is this refusal: what tells it from any other (core/no-terminal.ts clearNoTerminal). */
export const isModelServersReason = (error: string): boolean => error.endsWith(NOT_READY) || error.startsWith(NOT_APPROVED) || isSettingsUnreadReason(error);
