import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Where work enters the main process: what the window asks (ipcMain), the local API's routes, and the clocks. Read from
 * the source, as written: a door is named by its channel, by its method and pattern, or, for the clocks, by its file
 * and how many it starts.
 */
export interface Doors { window: string[]; routes: string[]; clocks: string[] }

const WINDOW = /\b(?:ipcMain|ipc)\s*\.\s*(?:handle|handleOnce|on|once)\(\s*([^,]+?)\s*,/g;
const ROUTE = /\bapp_?\s*\.\s*(get|post|put|delete|patch)\(\s*([^,]+?)\s*,/g;
const CLOCK = /\bsetInterval\(/g;

/** `file` as it is under electron/, with forward slashes. */
export function doorsIn(file: string, source: string): Doors {
  const code = source.split('\n').filter(line => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
  const bare = (text: string) => text.replace(/^'(.*)'$/, '$1');
  const clocks = [...code.matchAll(CLOCK)].length;
  return {
    window: [...code.matchAll(WINDOW)].map(m => bare(m[1])),
    // A pattern kept in a constant is named with its file: two files may each have an ENDPOINT.
    routes: !file.startsWith('services/api-routes/') ? [] : [...code.matchAll(ROUTE)].map(m => `${m[1].toUpperCase()} ${/^[A-Z_]+$/.test(m[2]) ? `${m[2]} (${path.posix.basename(file)})` : bare(m[2])}`),
    clocks: clocks ? [`${file} x${clocks}`] : [],
  };
}

export function doorsOf(electronDir: string): Doors {
  const all: Doors = { window: [], routes: [], clocks: [] };
  for (const name of fs.readdirSync(electronDir, { recursive: true, encoding: 'utf-8' })) {
    const file = name.split(path.sep).join('/');
    if (!file.endsWith('.ts') || file.endsWith('.d.ts') || /(^|\/)(dist|node_modules)\//.test(file)) continue;
    const doors = doorsIn(file, fs.readFileSync(path.join(electronDir, name), 'utf-8'));
    all.window.push(...doors.window);
    all.routes.push(...doors.routes);
    all.clocks.push(...doors.clocks);
  }
  return { window: [...new Set(all.window)].sort(), routes: [...new Set(all.routes)].sort(), clocks: all.clocks.sort() };
}
