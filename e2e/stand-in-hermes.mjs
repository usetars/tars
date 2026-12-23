/**
 * A stand-in Hermes gateway, loopback only, no network: its schedules, their past runs, its profiles, and its kanban
 * plugin with several boards. Written from what Hermes's own code answers (hermes_cli/web_routers/cron.py and
 * profiles.py, plugins/kanban/dashboard/plugin_api.py, read on 23/12/2026): the paths, the fields, the refusals and
 * their sentences. Shared by e2e/schedules.spec.ts and e2e/kanban-board.spec.ts.
 *
 * `mode` is what a user can meet: 'up'; 'down', the connection cut with no answer; 'signed-out', 401 to everything;
 * 'slow', no answer until the mode changes. Every request is kept in `requests`, with the mode it met.
 */
import * as http from 'node:http';

const SCHEDULE_FORMS = 'Use:\n  - Duration: 30m, 2h\n  - Cron: 0 9 * * *\n  - Timestamp: 2026-02-03T14:00:00';
const COLUMNS = ['triage', 'todo', 'scheduled', 'ready', 'running', 'blocked', 'review', 'done'];
const now = () => Math.floor(Date.now() / 1000);

/** A schedule's notation as Hermes keeps it; null for one it refuses. */
function parsed(schedule) {
  const text = String(schedule).trim();
  const every = /^(?:every\s+)?(\d+)\s*(m|h)$/i.exec(text);
  if (every) {
    const minutes = Number(every[1]) * (every[2].toLowerCase() === 'h' ? 60 : 1);
    return minutes ? { kind: 'interval', minutes, display: `every ${minutes}m` } : null;
  }
  return text.split(/\s+/).length === 5 && /^[\d*/,\s-]+$/.test(text) ? { kind: 'cron', expr: text, display: text } : null;
}

export function cronJob(fields) {
  const schedule = parsed(fields.schedule) ?? { kind: 'cron', expr: fields.schedule, display: fields.schedule };
  return {
    prompt: '', deliver: 'local', enabled: true, state: 'scheduled', paused_at: null, next_run_at: null, last_run_at: null,
    last_status: null, last_error: null, profile: 'default', profile_name: fields.profile ?? 'default',
    ...fields, schedule, schedule_display: schedule.display,
  };
}

export function kanbanTask(fields) {
  return {
    body: null, assignee: null, status: 'triage', priority: 0, created_by: 'dashboard', created_at: now(), started_at: null,
    completed_at: null, tenant: null, result: null, latest_summary: null, current_run_started_at: null, block_kind: null,
    link_counts: { parents: 0, children: 0 }, comment_count: 0, progress: null, ...fields,
  };
}

/**
 * `jobs` from cronJob; `runs` by job id, newest first, in the shape of /runs; `profiles` in that of /api/profiles;
 * `boards` by slug: `{ name, tasks, comments, events, links }`, the last three by task id.
 */
export async function startStandInHermes({ jobs = [], runs = {}, profiles = [], boards = {} } = {}) {
  const requests = [];
  const waiting = new Set();
  const self = { jobs, runs, profiles, boards, requests, mode: 'up', port: 0, set, close };
  let made = 0;

  function set(mode) {
    self.mode = mode;
    for (const go of [...waiting]) go();
  }

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text ? JSON.parse(text) : undefined;
    const url = new URL(req.url, 'http://stand-in');
    const seen = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), mode: self.mode, ...(body === undefined ? {} : { body }) };
    requests.push(seen);
    while (self.mode === 'slow') await new Promise(go => { waiting.add(go); }).then(() => waiting.clear());
    if (self.mode === 'down') { req.socket.destroy(); return; }
    const answer = (status, payload) => {
      seen.status = status;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (self.mode === 'signed-out') { answer(401, { detail: 'Unauthorized' }); return; }
    if (url.pathname === '/api/status') { answer(200, { version: '0.21.5', auth_required: false, gateway_state: 'running' }); return; }
    if (url.pathname === '/api/profiles') { answer(200, { profiles: self.profiles }); return; }
    const cron = /^\/api\/cron\/jobs(?:\/([^/]+)(?:\/([a-z]+))?)?$/.exec(url.pathname);
    if (cron) { onCron(req.method, cron[1], cron[2], url.searchParams, body, answer); return; }
    const kanban = /^\/api\/plugins\/kanban\/(.+)$/.exec(url.pathname);
    if (kanban) { onKanban(req.method, kanban[1].split('/').map(decodeURIComponent), url.searchParams, body, answer); return; }
    answer(404, { detail: 'Not Found' });
  });

  function onCron(method, id, verb, query, body, answer) {
    if (!id && method === 'GET') return answer(200, self.jobs);
    if (!id && method === 'POST') {
      if (!parsed(body.schedule)) return answer(400, { detail: `Invalid schedule '${body.schedule}'. ${SCHEDULE_FORMS}` });
      made += 1;
      const job = cronJob({ id: `made${made}`, ...body, profile: query.get('profile') ?? 'default' });
      self.jobs.push(job);
      return answer(200, job);
    }
    const job = self.jobs.find(one => one.id === id);
    if (!job) return answer(404, { detail: 'Job not found' });
    if (verb === 'runs') return answer(200, { runs: (self.runs[id] ?? []).slice(0, Number(query.get('limit') ?? 20)), limit: Number(query.get('limit') ?? 20) });
    if (method === 'DELETE') {
      self.jobs.splice(self.jobs.indexOf(job), 1);
      return answer(200, { ok: true });
    }
    if (method === 'PUT') {
      const { schedule, ...rest } = body.updates;
      if (schedule !== undefined) {
        const kept = parsed(schedule);
        if (!kept) return answer(400, { detail: `Invalid schedule '${schedule}'. ${SCHEDULE_FORMS}` });
        Object.assign(job, { schedule: kept, schedule_display: kept.display });
      }
      Object.assign(job, rest);
      return answer(200, job);
    }
    if (verb === 'pause') Object.assign(job, { enabled: false, state: 'paused', paused_at: new Date().toISOString() });
    else if (verb === 'resume') Object.assign(job, { enabled: true, state: 'scheduled', paused_at: null });
    else if (verb !== 'trigger') return answer(405, { detail: 'Method Not Allowed' });
    return answer(200, job);
  }

  function onKanban(method, [what, id, more], query, body, answer) {
    if (what === 'boards') {
      const list = Object.entries(self.boards).map(([slug, board]) => ({
        slug, name: board.name, total: board.tasks.filter(task => task.status !== 'archived').length, project_name: board.project ?? null, is_current: slug === 'default',
      }));
      return answer(200, { boards: list, current: 'default' });
    }
    const slug = query.get('board') || 'default';
    const board = self.boards[slug];
    if (!board) return answer(404, { detail: `board '${slug}' does not exist` });
    if (what === 'board') {
      const names = query.get('include_archived') === 'true' ? [...COLUMNS, 'archived'] : COLUMNS;
      return answer(200, {
        columns: names.map(name => ({ name, tasks: board.tasks.filter(task => task.status === name) })),
        tenants: [], assignees: [...new Set([...self.profiles.map(one => one.name), ...board.tasks.map(task => task.assignee).filter(Boolean)])],
        latest_event_id: 0, now: now(),
      });
    }
    if (what !== 'tasks') return answer(404, { detail: 'Not Found' });
    if (!id && method === 'POST') {
      made += 1;
      const task = kanbanTask({ id: `t_new${made}`, title: body.title, body: body.body ?? null, assignee: body.assignee ?? null, priority: body.priority ?? 0, status: body.triage ? 'triage' : 'ready' });
      board.tasks.push(task);
      return answer(200, { task });
    }
    const task = board.tasks.find(one => one.id === id);
    if (!task) return answer(404, { detail: `task ${id} not found` });
    const comments = ((board.comments ??= {})[id] ??= []);
    if (more === 'comments' && method === 'POST') {
      comments.push({ id: comments.length + 1, task_id: id, author: body.author ?? 'dashboard', body: body.body, created_at: now() });
      task.comment_count = comments.length;
      return answer(200, { ok: true });
    }
    if (method === 'DELETE') {
      board.tasks.splice(board.tasks.indexOf(task), 1);
      return answer(200, { deleted: true, task_id: id });
    }
    const links = board.links?.[id] ?? { parents: [], children: [] };
    if (method === 'PATCH') return onPatch(board, task, links, body, answer);
    return answer(200, {
      task, comments, events: board.events?.[id] ?? [], attachments: [], links, child_results: [], runs: [],
      link_tasks: [...links.parents, ...links.children].map(one => board.tasks.find(other => other.id === one)).filter(Boolean).map(({ id: other, title, status }) => ({ id: other, title, status })),
    });
  }

  function onPatch(board, task, links, body, answer) {
    if (body.status === 'running') return answer(400, { detail: "Cannot set status to 'running' directly; use the dispatcher/claim path" });
    const open = links.parents.map(id => board.tasks.find(one => one.id === id)).filter(one => one && one.status !== 'done');
    if (body.status === 'ready' && open.length) {
      return answer(409, { detail: `Cannot move to 'ready': blocked by parent(s) not done \u2014 ${open.map(one => `'${one.title}' (${one.id}, status=${one.status})`).join(', ')}` });
    }
    // Hermes takes an absent or a null assignee as "leave it", and an empty one as "nobody".
    if (typeof body.assignee === 'string') task.assignee = body.assignee || null;
    for (const key of ['status', 'title', 'body', 'priority']) if (body[key] !== undefined && body[key] !== null) task[key] = body[key];
    if (body.status === 'done') Object.assign(task, { completed_at: now(), latest_summary: body.summary ?? null });
    return answer(200, { task });
  }

  async function close() {
    set('down');
    server.closeAllConnections();
    await new Promise(done => server.close(() => done()));
  }

  await new Promise(done => server.listen(0, '127.0.0.1', done));
  self.port = server.address().port;
  return self;
}

/** What the sandbox's ~/.tars needs for the app to reach it. */
export const standInConnection = port => ({ mode: 'local', localPort: port, authMode: 'token' });

/**
 * Answers, in the main process, for the calls whose build still says "This build cannot ...": the same requests to the
 * same stand-in, in the shapes of src/types/electron.d.ts. A channel the engine answers by itself is left alone, so
 * that the spec goes through the engine the day it does. Returns the channels it answered for: the run records them.
 */
export async function answerForTheEngine(app, page, port) {
  const missing = await page.evaluate(async () => {
    const hermes = window.electronAPI.hermes;
    const asked = {
      'hermes:crons:create': () => hermes.cronCreate({ name: '', schedule: '', prompt: '' }),
      'hermes:crons:runs': () => hermes.cronRuns({ jobId: 'none' }),
      'hermes:profiles:list': () => hermes.profiles(),
      'hermes:kanban:boards': () => hermes.kanbanBoards(),
    };
    const out = [];
    for (const [channel, ask] of Object.entries(asked)) {
      const answer = await ask().catch(() => ({}));
      if (/^This build cannot/.test(answer.error ?? '')) out.push(channel);
    }
    return out;
  });
  await app.evaluate(({ ipcMain }, { channels, base }) => {
    const call = async (path, method = 'GET', body) => {
      const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      const answer = await res.json();
      return res.ok ? { ok: true, answer } : { ok: false, refusal: { success: false, error: answer.detail, needsSignIn: res.status === 401 } };
    };
    const iso = seconds => (typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : undefined);
    const handlers = {
      'hermes:crons:create': async (_event, draft) => {
        const at = draft.profile ? `?profile=${draft.profile}` : '';
        const made = await call(`/api/cron/jobs${at}`, 'POST', { name: draft.name, schedule: draft.schedule, prompt: draft.prompt, deliver: 'local' });
        if (!made.ok) return made.refusal;
        if (draft.active === false) await call(`/api/cron/jobs/${made.answer.id}/pause${at}`, 'POST');
        return { success: true, job: made.answer };
      },
      'hermes:crons:runs': async (_event, { jobId, limit = 20 }) => {
        const read = await call(`/api/cron/jobs/${jobId}/runs?limit=${limit}`);
        if (!read.ok) return read.refusal;
        return { success: true, runs: read.answer.runs.map(run => {
          const said = /^(COMPLETED|FAILED|CANCELLED|MISSED)\b/.exec(run.title ?? '');
          return { id: run.id, status: said?.[1].toLowerCase(), startedAt: iso(run.started_at), finishedAt: iso(run.ended_at), title: run.title, preview: run.preview ?? undefined, active: run.is_active || undefined };
        }) };
      },
      'hermes:profiles:list': async () => {
        const read = await call('/api/profiles');
        if (!read.ok) return read.refusal;
        return { success: true, profiles: read.answer.profiles.map(one => ({ name: one.name, label: one.display_name || one.name, isDefault: one.is_default, model: one.model ?? null })) };
      },
      'hermes:kanban:boards': async () => {
        const read = await call('/api/plugins/kanban/boards');
        if (!read.ok) return read.refusal;
        return { success: true, boards: read.answer.boards.map(({ slug, name, total }) => ({ slug, name, total })) };
      },
    };
    for (const channel of channels) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, handlers[channel]);
    }
  }, { channels: missing, base: `http://127.0.0.1:${port}` });
  return missing;
}
