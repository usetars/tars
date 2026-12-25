import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';

/**
 * /api/local-file serves a picture by its bytes, never by its name (electron/utils/picture-file.ts).
 *
 * How it can fail, written before the code:
 * 1. An SVG is served as image/svg+xml, which a page draws: named .svg, or named .png.
 * 2. An SVG is answered to a page that asks for a picture (sec-fetch-dest: image), under any type.
 * 3. A PNG, JPEG, GIF or WebP is refused to that page, or is given the type of its name: a PNG named .svg.
 * 4. Any other attachment, opened from its row, is refused or loses its type or a byte.
 */

vi.mock('../../../../electron/services/vault-db', () => ({
  getVaultDb: () => { throw new Error('no database in this test'); },
  ftsSearch: vi.fn(),
}));

import { registerVaultRoutes } from '../../../../electron/services/api-routes/vault-routes';
import { VAULT_DIR } from '../../../../electron/constants';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';

const attachments = path.join(VAULT_DIR, 'attachments');
const SVG = Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

let server: http.Server;
let port: number;

beforeEach(async () => {
  expect(VAULT_DIR.startsWith(process.env.HOME!), 'the vault is not under the throwaway HOME').toBe(true);
  fs.mkdirSync(attachments, { recursive: true });
  const app: RouteApp = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  registerVaultRoutes(app, {} as RouteContext);
  const route = app.routes.find(r => r.method === 'GET' && r.pattern === '/api/local-file')!;
  // What api-server.ts does around a handler, and nothing more.
  server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const sendJson = (data: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const routeReq = { method: 'GET', pathname: url.pathname, url, body: {}, raw: req, res, params: {} } as unknown as RouteRequest;
    void route.handler(routeReq, sendJson, {} as RouteContext);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
});

function get(name: string, bytes: Buffer, asPicture: boolean): Promise<{ status: number; type: string; body: Buffer }> {
  const file = path.join(attachments, name);
  fs.writeFileSync(file, bytes);
  return new Promise((resolve, reject) => {
    const headers = asPicture ? { 'sec-fetch-dest': 'image' } : {};
    http.get({ host: '127.0.0.1', port, path: `/api/local-file?path=${encodeURIComponent(file)}`, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

describe('/api/local-file and pictures', () => {
  for (const name of ['drawing.svg', 'drawing.png']) {
    it(`1, 2. an SVG named ${name} is a download from its row, and refused as a picture`, async () => {
      const opened = await get(name, SVG, false);
      expect(opened).toMatchObject({ status: 200, type: 'application/octet-stream' });
      expect(opened.body.equals(SVG)).toBe(true);
      expect((await get(name, SVG, true)).status).toBe(415);
    });
  }

  it('3. the four kinds are served to a page under their own type, whatever their name', async () => {
    const kinds: Array<[string, Buffer, string]> = [
      ['dot.png', PNG, 'image/png'],
      ['dot.svg', PNG, 'image/png'],
      ['photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'image/jpeg'],
      ['moving.gif', Buffer.from('GIF89a'), 'image/gif'],
      ['small.webp', Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1'), 'image/webp'],
    ];
    for (const [name, bytes, type] of kinds) {
      const answer = await get(name, bytes, true);
      expect(answer, name).toMatchObject({ status: 200, type });
      expect(answer.body.equals(bytes), name).toBe(true);
    }
  });

  it('4. another attachment keeps its type and its bytes when it is opened, one that speaks of SVG too', async () => {
    for (const [name, text, type] of [['report.txt', 'a report', 'text/plain'], ['about.txt', 'how <svg > is written', 'text/plain'], ['data.json', '{}', 'application/json']]) {
      const answer = await get(name, Buffer.from(text), false);
      expect(answer, name).toMatchObject({ status: 200, type });
      expect(answer.body.toString(), name).toBe(text);
    }
  });
});
