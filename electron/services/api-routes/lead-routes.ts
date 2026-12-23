import { RouteApp, RouteContext } from './types';
import { leadDecides, leadToldOf, questionsForLead } from '../permission-asks';

/**
 * A worker's question, answered by its lead (BAC-906; services/lead-answers.ts says why and what stays).
 *
 * GET /api/worker-questions, what worker_questions calls: the questions Tars holds for the caller's workers, whole, as
 * data. POST /api/worker-questions/:workerId/answer { decision, fingerprint, reason? }, what answer_worker_question
 * calls: allow or deny that one question. The caller is the agent its own token names (req.callerAgentId, never a
 * header): the shared token, Tars's pass and a gateway's secret name nobody, and are refused. Who may answer is read
 * from the fleet at each call (permission-asks.ts leadDecides). An answer typed at the worker's dialog comes back once
 * Tars knows how it went, 10 s at most, within the 30 s a Tars tool waits: `not-delivered` or `not-confirmed`, and why.
 */
const ANSWER_KEYS = new Set(['decision', 'fingerprint', 'reason']);

export function registerLeadRoutes(app: RouteApp, _ctx: RouteContext): void {
  app.get('/api/worker-questions', (req, sendJson) => {
    if (!req.callerAgentId) {
      sendJson({ error: "A worker's questions are read by its orchestrator, with its own token: this call names no agent.", code: 'needs_identity' }, 403);
      return;
    }
    sendJson({ questions: questionsForLead(req.callerAgentId) });
  });

  app.post(/^\/api\/worker-questions\/([^/]+)\/answer$/, async (req, sendJson) => {
    if (!req.callerAgentId) {
      sendJson({ error: "A worker's question is answered by its orchestrator, with its own token: this call names no agent.", code: 'needs_identity' }, 403);
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const extra = Object.keys(body).filter((k) => !ANSWER_KEYS.has(k));
    if (extra.length) {
      sendJson({ error: `An answer is a decision, the fingerprint of the question and a reason, nothing else (not ${extra.join(', ')})`, code: 'not-a-decision' }, 400);
      return;
    }
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const taken = leadDecides(req.callerAgentId, req.params.id, body.decision, body.fingerprint, reason);
    if (!taken.ok) {
      sendJson({ error: taken.error, code: taken.code }, taken.status);
      return;
    }
    const went = await taken.arrived;
    if (went && (went.unconfirmed || went.delivered === 'not-delivered')) {
      sendJson({ error: leadToldOf(req.params.id, went), code: went.unconfirmed ? 'not-confirmed' : 'not-delivered' }, 409);
    } else sendJson(taken.note ? { success: true, note: taken.note } : { success: true });
  });
}
