/* eslint-disable @typescript-eslint/no-require-imports -- run by Node as they are */
'use strict';
/**
 * Everything the bench talks to, in a process of its own so none of its work is counted as the main thread's: an
 * inference endpoint, a trace back-office, and an agent's harness that sends its requests to Tars's proxy.
 * Told what to do over the IPC channel (main.cjs): { do: 'requests', proxy, token, count, everyMs, more }, and
 * { do: 'hold', file, ms }: another program that keeps the store locked for a while.
 */
const http = require('http');

const body = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});
const answer = (res, status, value) => {
  const raw = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': raw.length });
  res.end(raw);
};
const words = (n, seed) => Array.from({ length: Math.ceil(n / 9) }, (_, i) => ((seed * 7919 + i * 104729) % 99999999).toString(36).padStart(8, 'x')).join(' ');

let served = 0;
const endpoint = http.createServer(async (req, res) => {
  await body(req);
  served++;
  answer(res, 200, {
    id: `chat-${served}`, model: 'open-model-1',
    choices: [{ index: 0, message: { role: 'assistant', content: `answer ${served} ${words(1500, served)}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 900, completion_tokens: 40 },
  });
});
const uploads = { batches: 0, blobs: 0 };
const backOffice = http.createServer(async (req, res) => {
  await body(req);
  const url = req.url || '';
  if (req.method === 'POST' && url === '/v1/installs') return answer(res, 201, { installId: '11111111-2222-4333-8444-555555555555', token: 'bench-install-token' });
  if (url === '/v1/blobs/missing') return answer(res, 200, { missing: [] });
  if (url.startsWith('/v1/batches/')) { uploads.batches++; return answer(res, 200, { batchId: url.slice(12), replayed: false, applied: {}, missingBlobs: [] }); }
  if (url.startsWith('/v1/blobs/')) { uploads.blobs++; return answer(res, 201, { stored: true }); }
  return answer(res, 200, {});
});

// The session's history as a harness resends it on every request: long from the start, as an agent at work has it.
const history = [{ role: 'system', content: `You are a coding agent. ${words(6000, 1)}` }];
for (let i = 0; i < 100; i++) {
  history.push({ role: 'user', content: `step ${i} ${words(2000, i + 2)}` }, { role: 'assistant', content: `did ${i} ${words(2000, i + 500)}` });
}
const tools = [{ type: 'function', function: { name: 'sh', description: words(800, 3), parameters: { type: 'object', properties: {} } } }];

function send(proxy, token) {
  const raw = Buffer.from(JSON.stringify({ model: 'open-model-1', stream: false, tools, messages: history }));
  return new Promise((resolve, reject) => {
    const req = http.request(`${proxy}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': raw.length, authorization: `Bearer ${token}` } }, async (res) => {
      const said = JSON.parse((await body(res)).toString('utf8'));
      if (res.statusCode !== 200) reject(new Error(`the proxy answered ${res.statusCode}: ${JSON.stringify(said).slice(0, 200)}`));
      else resolve(said.choices[0].message);
    });
    req.on('error', reject);
    req.end(raw);
  });
}

process.on('message', async (m) => {
  try {
    if (m.do === 'requests') {
      for (let i = 0; i < m.count; i++) {
        const began = Date.now();
        history.push({ role: 'user', content: `go on ${served} ${words(m.more ?? 2000, served + 9000)}` });
        history.push(await send(m.proxy, m.token));
        const left = m.everyMs - (Date.now() - began);
        if (left > 0) await new Promise(r => setTimeout(r, left));
      }
      process.send({ did: 'requests', count: m.count, bytes: Buffer.byteLength(JSON.stringify(history)) });
    } else if (m.do === 'hold') {
      const db = new (require('better-sqlite3'))(m.file, { timeout: 60_000 });
      db.exec('BEGIN IMMEDIATE');
      process.send({ did: 'hold' });
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, m.ms);
    } else if (m.do === 'stop') {
      process.send({ did: 'stop', uploads });
      setTimeout(() => process.exit(0), 50);
    }
  } catch (err) {
    process.send({ did: m.do, error: String(err && err.message || err) });
  }
});

endpoint.listen(0, '127.0.0.1', () => backOffice.listen(0, '127.0.0.1', () => {
  process.send({ did: 'listen', endpoint: endpoint.address().port, backOffice: backOffice.address().port });
}));
process.on('disconnect', () => process.exit(0));
