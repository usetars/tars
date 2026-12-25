import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';

/**
 * How large one call to a Tars MCP server may be (2.1.3): 10,000 elements in all, the items of its lists and the
 * fields of its objects counted together, whatever their depth. The largest call the contract records holds 9.
 *
 * How it fails, written before the code:
 * N1. A server is built without the limit, or with one of its own: each of the six takes the shared options.
 * N2. A call over the limit reaches the tool: it is refused before the tool's schema reads it, and the answer names
 *     the limit.
 * N3. A call at the limit is refused: only what is over it is.
 * N4. The limit changes what an agent sees: tools/list, schemas included, is the same with it and without it. (What
 *     the six servers list is recorded whole by contracts/mcp-servers.contract.mjs, which must stay identical.)
 */

const MODULES = path.resolve('mcp-orchestrator/node_modules');
const SDK = path.join(MODULES, '@modelcontextprotocol/sdk/dist/esm/server');
const SERVERS = ['mcp-orchestrator', 'mcp-memory', 'mcp-kanban', 'mcp-vault', 'mcp-socialdata', 'mcp-x'];
const SECRET = 's'.repeat(40);

let server: http.Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

/** A real SDK server with one tool that takes a list, reached as Tars reaches a shared one. */
async function probe(options?: { maxToolInputElements: number }) {
  const { sharedHandler, SHARED_HEADERS, SHARED_TRANSPORT_OPTIONS } = await import('../../mcp-shared/src/shared-host');
  const { McpServer } = await import(path.join(SDK, 'mcp.js'));
  const { StreamableHTTPServerTransport } = await import(path.join(SDK, 'streamableHttp.js'));
  const { z } = await import(path.join(MODULES, 'zod/index.js'));
  const ran: number[] = [];
  server = http.createServer(sharedHandler(SECRET, {
    createServer: () => {
      const mcp = new McpServer({ name: 'probe', version: '1.0.0' }, options);
      mcp.tool('label', 'Labels a task', { labels: z.array(z.string()).optional(), to: z.string().nullable().optional() },
        async ({ labels }: { labels?: string[] }) => {
          ran.push(labels?.length ?? 0);
          return { content: [{ type: 'text', text: 'done' }] };
        });
      return mcp;
    },
    createTransport: () => new StreamableHTTPServerTransport(SHARED_TRANSPORT_OPTIONS),
  }));
  await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const ask = async (method: string, params: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer tok',
        [SHARED_HEADERS.secret]: SECRET, [SHARED_HEADERS.agentId]: 'a1',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const data = /^data: (.*)$/m.exec(await res.text());
    if (!data) throw new Error(`no answer to ${method}: ${res.status}`);
    return JSON.parse(data[1]);
  };
  return { ran, ask };
}

/** Arguments of `total` elements: the field `labels` is one, each label another. */
const call = (total: number) => ({ name: 'label', arguments: { labels: Array.from({ length: total - 1 }, () => 'a') } });

describe('how large one call to a Tars MCP server may be', () => {
  it('N1. each of the six servers takes the shared options, and no others', () => {
    for (const s of SERVERS) {
      const source = fs.readFileSync(path.join(s, 'src', 'index.ts'), 'utf8');
      const built = source.match(/new McpServer\(\{[^}]*\}[^)]*\)/g) ?? [];
      expect(built.length, s).toBe(1);
      expect(built[0], s).toMatch(/\}, SHARED_SERVER_OPTIONS\)$/);
    }
  });

  it('N2. a call over the limit is refused, and the tool does not run', async () => {
    const { SHARED_SERVER_OPTIONS } = await import('../../mcp-shared/src/shared-host');
    const { ran, ask } = await probe(SHARED_SERVER_OPTIONS);
    const answer = await ask('tools/call', call(10_001));
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toMatch(/more than the maximum of 10000 elements/);
    expect(ran).toEqual([]);
  });

  it('N3. a call at the limit runs', async () => {
    const { SHARED_SERVER_OPTIONS } = await import('../../mcp-shared/src/shared-host');
    const { ran, ask } = await probe(SHARED_SERVER_OPTIONS);
    const answer = await ask('tools/call', call(10_000));
    expect(answer.result).toEqual({ content: [{ type: 'text', text: 'done' }] });
    expect(ran).toEqual([9_999]);
  });

  it('N4. the tools listed, and their schemas, are the same with the limit and without it', async () => {
    const { SHARED_SERVER_OPTIONS } = await import('../../mcp-shared/src/shared-host');
    const without = await (await probe()).ask('tools/list', {});
    server!.close();
    const withLimit = await (await probe(SHARED_SERVER_OPTIONS)).ask('tools/list', {});
    expect(withLimit.result).toEqual(without.result);
    expect(withLimit.result.tools[0].inputSchema.properties).toEqual({
      labels: { type: 'array', items: { type: 'string' } },
      to: { type: ['string', 'null'] },
    });
  });
});
