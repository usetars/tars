/**
 * Hermes is the only voice on the user's Telegram (JeanBrasse's decisions 2 of 2026-10-01, and traps 1 and 2 of
 * section 9 of DESIGN-RELAIS-HERMES-V2.md). Until 2.0.5 that held only while the relay was on; since Tars's own bot
 * went (services/telegram-retired.ts), it holds always:
 *
 * - mcp-telegram is never registered: it sent with the bot's token straight to Telegram, past the relay and its rules.
 * - Where a 2.0.4 registered it, every start takes it out of the CLI (dead-mcp-servers.ts). The one way left to write
 *   to the user is the orchestrator's send_telegram, which goes through the relay, or says how to turn it on.
 */

/** The servers Tars bundles, in the order it registers them. */
export function bundledMcpServers(): string[] {
  return ['claude-mgr-orchestrator', 'tars-memory', 'claude-mgr-kanban', 'claude-mgr-vault', 'dorothy-socialdata', 'dorothy-x'];
}
