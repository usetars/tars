import { describe, it, expect } from 'vitest';
import * as path from 'node:path';
import judged from '../setup/main-process-doors.json';
import { doorsIn, doorsOf } from '../setup/main-process-doors';

/**
 * Nothing new reaches the main process unjudged: what the window asks, a route of the local API or a clock is written in
 * setup/main-process-doors.json with what it costs, before it ships (BAC-1241).
 *
 * To add one: read what it does down to the disk, the CLIs and git, with months of work behind it, then add its line:
 *   "short: <why it stays short>"      bounded, in memory, or awaited
 *   "sliced: <what shares it>"         long, and shared with the rest of Tars (core/breath.ts, fs.promises, execCli)
 * The other verdicts are those of the inventory of 25/12, a list that only gets shorter: "read 25/12" (read, nothing
 * longer than 250 ms found), "long: <what>" (known, not shared yet) and "open" (not followed to its end yet).
 *
 * How it fails, written before the code:
 * 1. A request, a route or a clock is added and nobody says what it costs.
 * 2. It is written down with a verdict that judges nothing, or as one of the inventory's.
 * 3. A line stays for a door that is gone, and would cover another of the same name later.
 * 4. The reading of the source sees no door, or misses a form the code uses: everything then passes.
 */

const ELECTRON = path.resolve(__dirname, '../../electron');
/** The inventory's own verdicts, how many of each: lowered as they are judged or shared, never raised. */
const AT_MOST = { 'read 25/12': 303, open: 123, long: 23 };

const doors = doorsOf(ELECTRON);
const lists = ['window', 'routes', 'clocks'] as const;

describe('what reaches the main process', () => {
  it.each(lists)('1 and 3. every one of the %s is judged, and nothing else is', (list) => {
    expect(Object.keys(judged[list]).sort()).toEqual([...doors[list]].sort());
  });

  it('2. each verdict says something, and the inventory only gets shorter', () => {
    const verdicts = lists.flatMap(list => Object.entries(judged[list] as Record<string, string>));
    expect(verdicts.filter(([, v]) => !/^(read 25\/12|open|(short|sliced|long): \S.{7,})$/.test(v))).toEqual([]);
    for (const [kind, most] of Object.entries(AT_MOST)) {
      expect(verdicts.filter(([, v]) => v.split(':')[0] === kind).length, kind).toBeLessThanOrEqual(most);
    }
  });

  it('4. each form a door takes in the source is seen', () => {
    expect(doorsIn('services/api-routes/some-routes.ts', [
      "ipcMain.handle('a:one', async () => 1);",
      "  ipc.handle(",
      "    'a:two',",
      "    async () => 2);",
      "ipcMain.on('a:three', () => {});",
      "app.get('/api/one', (req, sendJson) => {});",
      'app_.post(/^\\/api\\/two\\/([^/]+)$/, async (req, sendJson) => {});',
      'app.post(ENDPOINT, (req, sendJson) => {});',
      'setInterval(look, 1000);',
      '// setInterval(old, 1000);',
      " * ipcMain.handle('a:comment', x)",
    ].join('\n'))).toEqual({
      window: ['a:one', 'a:two', 'a:three'],
      routes: ['GET /api/one', 'POST /^\\/api\\/two\\/([^/]+)$/', 'POST ENDPOINT (some-routes.ts)'],
      clocks: ['services/api-routes/some-routes.ts x1'],
    });
    expect(doors.window).toEqual(expect.arrayContaining(['usage:tasks', 'agent:list', 'traces:list']));
    expect(doors.routes).toEqual(expect.arrayContaining(['GET /api/agents', 'POST /api/hooks/status']));
    expect(doors.clocks).toEqual(expect.arrayContaining(['services/agent-sleep.ts x1']));
  });
});
