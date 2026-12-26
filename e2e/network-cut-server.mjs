/**
 * The model server of model-request-network-cut.spec.ts, on the far side of a network link that the spec really cuts
 * (e2e/network-cut.sh gives each its own network). It counts what arrives: one JSON line per request in its own log,
 * with the connection it came on, never a header. What it does is said by the last user message:
 *   CUT BEFORE   the whole request is read, and the answer waits 20 s before its first byte
 *   CUT MIDDLE   the answer is a word every 200 ms, for 60 s
 *   CUT LEAVING  a first request is answered with a tool call that takes 1 s; meanwhile nothing this side sends can
 *                reach Tars any more, so that the request carrying the tool's result arrives whole and Tars never knows
 * A request that says none of them, or that comes a second time, is answered at once.
 *
 *   node e2e/network-cut-server.mjs <port> <log>
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import { execFileSync } from 'node:child_process';

const [port, log] = [Number(process.argv[2]), process.argv[3]];
const MODEL_ID = 'stand-in-coder';
const pause = ms => new Promise(r => setTimeout(r, ms));
const note = entry => fs.appendFileSync(log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const ip = (...args) => execFileSync('ip', args);
const text = m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''));

const arrived = new Map();
let connections = 0;

const server = http.createServer(async (req, res) => {
  const chunks = [];
  try { for await (const c of req) chunks.push(c); } catch { return; }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: MODEL_ID, object: 'model' }] }));
    return;
  }
  const { messages = [] } = JSON.parse(Buffer.concat(chunks).toString());
  const at = messages.findLastIndex(m => m.role === 'user');
  const cut = /CUT (BEFORE|MIDDLE|LEAVING)/.exec(text(messages[at] ?? {}))?.[1] ?? 'none';
  const step = messages.slice(at + 1).some(m => m.role === 'tool') ? 'result' : 'ask';
  const name = `${cut} ${step}`;
  const nth = (arrived.get(name) ?? 0) + 1;
  arrived.set(name, nth);
  note({ arrived: name, nth, connection: req.socket.id, bytes: Buffer.concat(chunks).length });

  const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: MODEL_ID, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
  const head = () => res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const end = finish => { send({}, finish); res.end('data: [DONE]\n\n'); };

  if (cut === 'LEAVING' && step === 'ask') {
    const peer = req.socket.remoteAddress.replace(/^::ffff:/, '');
    // Tars has the whole answer 200 ms later; the tool's result comes 1 s after it. From then on, what this side sends
    // goes to a hardware address nobody has.
    res.on('finish', async () => {
      await pause(200);
      ip('neigh', 'replace', peer, 'lladdr', '02:00:00:00:00:01', 'dev', 'eth0', 'nud', 'permanent');
      note({ unheard: true });
    });
    head();
    send({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'run_shell_command', arguments: JSON.stringify({ command: 'sleep 1; echo done' }) } }] });
    end('tool_calls');
    return;
  }
  // Heard again, once the spec has cut the link.
  if (cut === 'LEAVING' && nth === 1) {
    const peer = req.socket.remoteAddress.replace(/^::ffff:/, '');
    setTimeout(() => ip('neigh', 'del', peer, 'dev', 'eth0'), 5_000);
  }
  if (cut === 'BEFORE' && nth === 1) await pause(20_000);
  head();
  for (let i = 0; cut === 'MIDDLE' && nth === 1 && i < 300 && !res.destroyed; i++) {
    send({ content: `word${i} ` });
    if (i === 5) note({ answering: name });
    await pause(200);
  }
  send({ content: 'answered' });
  end('stop');
});
server.on('connection', socket => { socket.id = ++connections; socket.on('error', () => {}); });
server.keepAliveTimeout = 60_000;
server.listen(port, '0.0.0.0', () => note({ listening: port }));
