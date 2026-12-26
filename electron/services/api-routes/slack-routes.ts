import { RouteApp, RouteContext } from './types';
import { chatHeadOf } from '../chat-senders';
import { callerRights, mayWriteSlack, writeRefusal } from '../agent-rights';

export function registerSlackRoutes(app: RouteApp, ctx: RouteContext): void {
  // POST /api/slack/send
  app.post('/api/slack/send', async (req, sendJson) => {
    // Who may write, from the token's agent alone (BAC-1243): an orchestrator, the lone agent of a project
    // without one, and a worker answering the Slack message a person last sent it, in that channel and thread.
    const rights = req.internal ? undefined : callerRights(req.callerAgentId);
    if (!req.internal && (!rights || !mayWriteSlack(rights))) {
      sendJson({ error: writeRefusal(req.callerAgentId) }, 403);
      return;
    }
    const { message } = req.body as { message: string };
    if (!message) {
      sendJson({ error: 'message is required' }, 400);
      return;
    }

    const slackApp = ctx.getSlackApp();
    // The settings as they are now, not the server's startup snapshot.
    const settings = ctx.getAppSettings();
    if (!slackApp || !settings.slackChannelId) {
      sendJson({ error: 'Slack not configured or no channel ID' }, 400);
      return;
    }

    try {
      const reply = rights && !rights.orchestrator && !rights.lone ? rights.reply : undefined;
      const postParams: { channel: string; text: string; mrkdwn: boolean; thread_ts?: string } = {
        channel: reply ? reply.channelId : (ctx.slackResponseChannel || settings.slackChannelId),
        // Headed by the chat it comes from: Slack's way to name it (PR F).
        text: `${chatHeadOf(req.callerAgentId)}:crown: ${message}`,
        mrkdwn: true,
      };
      const threadTs = reply ? reply.threadTs : ctx.slackResponseThreadTs;
      if (threadTs) {
        postParams.thread_ts = threadTs;
      }
      await slackApp.client.chat.postMessage(postParams);
      sendJson({ success: true });
    } catch (err) {
      sendJson({ error: `Failed to send: ${err}` }, 500);
    }
  });
}
