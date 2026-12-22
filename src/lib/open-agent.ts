/**
 * Where a click on an agent goes: the Workspace, on that agent. The one place that says it: every link to an agent takes
 * its address here, so another destination is one line to change.
 */
export const AGENT_PARAM = 'agent';

export const agentHref = (agentId: string): string => `/?${AGENT_PARAM}=${encodeURIComponent(agentId)}`;
