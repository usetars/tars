import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as http from 'node:http';
import { appendHermesMemory } from '../../../electron/services/hermes-client';
import type { HermesConnection } from '../../../electron/types/hermes';

/**
 * A note added to Hermes's memory never costs what the memory held.
 *
 * The gateway has no way to append: Tars reads the file, adds the note and sends the whole back over it. So a read Tars
 * did not understand must end there.
 *
 * Every way it can fail, written before the code (26/12):
 * 1. The read answers 200 without the file in the form Tars knows (no data_url, one that is no base64 data URL, a body
 *    that is no object): it is taken for an empty file, and the note alone replaces the memory.
 * 2. It is refused, but nothing says so: the agent believes its note was kept.
 * 3. Over-correction: a file that is there and empty, or one that is not there yet (404), gets no note any more; or
 *    what the file held is not sent back whole before the note.
 */

type Upload = { path?: string; data_url?: string; overwrite?: boolean };
let server: http.Server;
let conn: HermesConnection;
let read: { status: number; body: unknown };
let uploads: Upload[];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const isRead = (req.url ?? '').startsWith('/api/files/read');
      if (!isRead) uploads.push(JSON.parse(raw) as Upload);
      res.writeHead(isRead ? read.status : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(isRead ? read.body : { path: '/root/.hermes/memories/MEMORY.md' }));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  conn = { mode: 'remote', url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
});
afterAll(async () => { await new Promise<void>(done => server.close(() => done())); });
beforeEach(() => { uploads = []; });

const dataUrl = (text: string) => `data:text/markdown;base64,${Buffer.from(text).toString('base64')}`;
const sent = () => Buffer.from(uploads[0].data_url!.split(',')[1], 'base64').toString('utf-8');

describe('a note added to Hermes\'s memory', () => {
  it.each<[string, unknown]>([
    ['no data_url', { ok: true }],
    ['the text under another name', { content: '# What Hermes knows' }],
    ['a data_url that is null', { data_url: null }],
    ['a data_url that is plain text', { data_url: '# What Hermes knows, and more' }],
    ['a data URL that is not base64', { data_url: 'data:text/markdown,What%20Hermes%20knows' }],
    ['no body', null],
    ['a list', []],
  ])('1, 2. a read answered with %s: nothing is sent, and the answer says so', async (_what, body) => {
    read = { status: 200, body };
    const result = await appendHermesMemory(conn, 'a note');
    expect(uploads).toEqual([]);
    expect(result.success).toBe(false);
    expect((result as { error: string }).error).toMatch(/MEMORY\.md.*nothing was written/i);
  });

  it('3. what the file held is sent back whole, the note after it', async () => {
    read = { status: 200, body: { data_url: dataUrl('# What Hermes knows\n') } };
    expect((await appendHermesMemory(conn, 'a note')).success).toBe(true);
    expect(sent()).toBe('# What Hermes knows\n\na note\n');
  });

  it.each<[string, typeof read]>([
    ['there and empty', { status: 200, body: { data_url: 'data:text/markdown;base64,' } }],
    ['not there yet', { status: 404, body: { detail: 'Not Found' } }],
  ])('3. a file %s gets the note', async (_what, answer) => {
    read = answer;
    expect((await appendHermesMemory(conn, 'a note')).success).toBe(true);
    expect(sent()).toBe('a note\n');
  });
});
