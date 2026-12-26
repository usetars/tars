import { RouteApp, RouteContext } from './types';
import { sendDiscordMessage } from '../discord-bot';
import { chatHeadOf } from '../chat-senders';
import { callerRights, mayWriteDiscord, writeRefusal } from '../agent-rights';

export function registerDiscordRoutes(app: RouteApp, ctx: RouteContext): void {
  // POST /api/discord/send: send_discord, an agent answering in Discord.
  app.post('/api/discord/send', async (req, sendJson) => {
    // Who may write, from the token's agent alone (BAC-1243): an orchestrator, the lone agent of a project
    // without one, and a worker answering the Discord message a person last sent it, in that channel only.
    const rights = req.internal ? undefined : callerRights(req.callerAgentId);
    if (!req.internal && (!rights || !mayWriteDiscord(rights))) {
      sendJson({ error: writeRefusal(req.callerAgentId) }, 403);
      return;
    }
    const { message, channel_id } = req.body as { message?: string; channel_id?: string };
    if (!message) {
      sendJson({ error: 'message is required' }, 400);
      return;
    }
    // The settings as they are now, not the server's startup snapshot.
    // Headed by the chat it comes from: Discord's way to name it (PR F).
    const forced = rights && !rights.orchestrator && !rights.lone ? rights.reply?.channelId : undefined;
    const sent = await sendDiscordMessage(`${chatHeadOf(req.callerAgentId)}👑 ${message}`, ctx.getAppSettings(), forced ?? channel_id);
    if (sent.ok) sendJson({ success: true });
    else sendJson({ error: sent.error }, sent.status);
  });
}
