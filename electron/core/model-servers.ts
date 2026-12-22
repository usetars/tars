/**
 * Why an agent on a model server was not started: the endpoint proxy does not listen on its port, and the agent's token
 * would go to whatever holds it (services/traces-runtime.ts endpointProxyRefusal). An error of its own kind, as
 * NoTerminalLeft and PortNotOurs are, so the agent keeps the reason (core/no-terminal.ts) and the API answers it
 * (core/pty-pool.ts apiAnswerForError). Its failures: __tests__/electron/core/endpoint-start-waits.test.ts.
 */
const NOT_READY = ' was not started: your model servers are not ready yet. Try again in a minute.';
const NOT_APPROVED = 'The owner has not approved the endpoint "';

/** The words drawn for the Dashboard's line (frame S2sGq). */
export const notReadyWords = (agentName: string): string => `${agentName}${NOT_READY}`;

/** An endpoint no agent may use before its approval: what the proxy answers, and a refused start. */
export const notApprovedWords = (endpointName: string): string =>
  `${NOT_APPROVED}${endpointName}" at this address yet: Settings, AI providers.`;

export class ModelServersNotReady extends Error {
  readonly code = 'model_servers_not_ready' as const;
  constructor(words: string) {
    super(words);
    this.name = 'ModelServersNotReady';
  }
}

/** Whether an agent's `error` is this refusal: what tells it from any other (core/no-terminal.ts clearNoTerminal). */
export const isModelServersReason = (error: string): boolean => error.endsWith(NOT_READY) || error.startsWith(NOT_APPROVED);
