/**
 * The user's other conversations are the window's alone (3.0.0's 30-day take-up; reports/resume-30-days/PLAN.md,
 * section 5, and the Audit's section C). Written before the code. How it fails:
 * 1. A route of the local API (any agent's token reaches it) lists or takes up conversations: an agent reads the
 *    titles and folders of every conversation of the account. No file under electron/services/api-routes/ reaches the
 *    listing or the take-up.
 * 2. An MCP tool does the same: no MCP server's source names them.
 * 3. The channels are not registered at all, or registered somewhere an agent's call arrives: they are
 *    host().handle handlers of electron/handlers/conversations-handlers.ts, and that file opens no route.
 * 4. The same three for the past sessions of Tars's projects, listed and read (sessions:list, sessions:read, sessions:last), with the file that
 *    keeps their titles, and for taking a
 *    project off Tars (projects:remove), which stops or deletes its agents.
 * 5. The same for a project whose folder is missing (projects:missing) and found again (projects:locate): an agent would move another's
 *    conversations. The owner's own click is asked for too.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PRIVATE_DIR, SESSION_FOLDERS_FILE, SESSIONS_INDEX_FILE } from '../../../electron/constants';

const ROOT = path.resolve(__dirname, '..', '..', '..');
const MODULES = /recent-conversations|conversation-takeup|conversations-handlers|conversations:(listRecent|takeUp)|project-sessions|session-formats|opencode-store|sessions-handlers|sessions:(list|read|last)|SESSIONS_INDEX_FILE|SESSION_FOLDERS_FILE|sessions-index|session-folders|project-remove|removed-projects|projects-handlers|projects:removed?|project-locate|project-move|projects:locate|project-folders|projects:missing/;

function sources(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|mts|js|mjs)$/.test(e.name)) out.push(p);
    }
  };
  walk(dir);
  return out;
}

describe('listing and taking up conversations are IPC only', () => {
  it('1. no route of the local API reaches them', () => {
    const hits = sources(path.join(ROOT, 'electron', 'services', 'api-routes')).filter(f => MODULES.test(fs.readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
    expect(fs.readFileSync(path.join(ROOT, 'electron', 'services', 'api-server.ts'), 'utf8')).not.toMatch(MODULES);
  });

  it('2. no MCP server names them', () => {
    const dirs = fs.readdirSync(ROOT).filter(d => /^mcp-/.test(d) && fs.existsSync(path.join(ROOT, d, 'src')));
    expect(dirs.length).toBeGreaterThan(0);
    const hits = dirs.flatMap(d => sources(path.join(ROOT, d, 'src'))).filter(f => MODULES.test(fs.readFileSync(f, 'utf8')));
    expect(hits).toEqual([]);
  });

  it('3. registered through host().handle in conversations-handlers.ts, which opens no route', () => {
    const file = path.join(ROOT, 'electron', 'handlers', 'conversations-handlers.ts');
    expect(fs.existsSync(file)).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).toMatch(/host\(\)\.handle\('conversations:listRecent'/);
    expect(text).toMatch(/host\(\)\.handle\('conversations:takeUp'/);
    expect(text).not.toMatch(/api-routes|registerRoute|createServer/);
  });

  it('4. so is taking a project off Tars, through projects-handlers.ts', () => {
    const text = fs.readFileSync(path.join(ROOT, 'electron', 'handlers', 'projects-handlers.ts'), 'utf8');
    expect(text).toMatch(/host\(\)\.handle\('projects:remove'/);
    expect(text).not.toMatch(/api-routes|registerRoute|createServer/);
  });

  it('5. so is finding a project\'s folder again, on the owner\'s click', () => {
    const text = fs.readFileSync(path.join(ROOT, 'electron', 'handlers', 'projects-handlers.ts'), 'utf8');
    expect(text).toMatch(/host\(\)\.handle\('projects:missing'/);
    expect(text).toMatch(/host\(\)\.handle\('projects:locate', async \(event, params: unknown\) => \{\s*if \(!host\(\)\.fromOwner\(event\)\) return/);
  });

  it('4. so are the past sessions, through sessions-handlers.ts', () => {
    const text = fs.readFileSync(path.join(ROOT, 'electron', 'handlers', 'sessions-handlers.ts'), 'utf8');
    expect(text).toMatch(/host\(\)\.handle\('sessions:list'/);
    expect(text).toMatch(/host\(\)\.handle\('sessions:read'/);
    expect(text).toMatch(/host\(\)\.handle\('sessions:last'/);
    expect(text).not.toMatch(/api-routes|registerRoute|createServer/);
  });

  it('4. what is kept of them is in the private folder, which no agent is handed', () => {
    expect(SESSIONS_INDEX_FILE).toBe(path.join(PRIVATE_DIR, 'sessions-index.json'));
    expect(SESSION_FOLDERS_FILE).toBe(path.join(PRIVATE_DIR, 'session-folders.json'));
  });
});
