/**
 * The database OpenCode keeps its sessions in, and Kilo its own (electron/services/opencode-store.ts), read by what the
 * file holds. The two shapes are the public ones of OpenCode 1.19.6 and 2.6.7: `session`, `message`, `part`, and
 * `session_v2`, `session_message`, `session_part`. The databases are made here; no real one is opened.
 *
 * How it fails, written before the code:
 * 1. The tables are chosen by a version number and not by what the file holds: OpenCode 2's sessions are not seen.
 * 2. A file that holds both gives a session twice, or its old copy; one that is only in the old tables is lost.
 * 3. OpenCode 1.19's own `session_message` table is taken for OpenCode 2's.
 * 4. A page is not bounded, skips a session or gives one twice.
 * 5. What was said: a tool call, a thought or a text the program added is taken for a message; the order is lost; a page
 *    ends in the middle of a time shared by several messages and skips one.
 * 6. A file that is no database, is missing, or holds other tables throws, or is said to be empty.
 * 7. Reading writes in the database.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { openSessionStore, type Page, type SessionStore, type StoredMessage, type StoredSession } from '../../../electron/services/opencode-store';
import { opencodeOne, opencodeTwo } from '../../setup/fixtures/opencode-db';

let dir: string;
let file: string;
let open: SessionStore[];

const store = (): SessionStore => { const s = openSessionStore(file); open.push(s); return s; };
const allSessions = (s: SessionStore, limit: number) => {
  const pages: string[][] = [];
  let after: string | null = null;
  do {
    const page: Page<StoredSession> = s.sessions(after, limit);
    pages.push(page.rows.map(r => r.id));
    after = page.next;
  } while (after);
  return pages;
};
const allMessages = (s: SessionStore, id: string, limit: number) => {
  const out: StoredMessage[] = [];
  let after: string | null = null;
  do {
    const page: Page<StoredMessage> = s.messages(id, after, limit);
    expect(page.rows.length).toBeLessThanOrEqual(limit);
    out.push(...page.rows);
    after = page.next;
  } while (after);
  return out;
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-opencode-store-'));
  file = path.join(dir, 'opencode.db');
  open = [];
});
afterEach(() => { for (const s of open) s.close(); });

describe('the sessions', () => {
  it('1. of OpenCode 1, from its tables', () => {
    const db = opencodeOne(file);
    db.session({ id: 'ses_one', directory: '/w/alpha', title: 'First', at: 5 });
    db.session({ id: 'ses_child', directory: '/w/alpha', title: 'A subagent', at: 6, parent: 'ses_one' });
    db.close();
    expect(store().sessions(null, 10)).toEqual({ next: null, rows: [
      { id: 'ses_child', folder: '/w/alpha', title: 'A subagent', parent: 'ses_one', at: 6 },
      { id: 'ses_one', folder: '/w/alpha', title: 'First', parent: null, at: 5 },
    ] });
  });

  it('1. of OpenCode 2, from its own, whatever the version written in a row', () => {
    const db = opencodeTwo(file);
    db.session({ id: 'ses_two', directory: '/w/alpha', title: null, at: 7, version: '1.19.6' });
    db.close();
    expect(store().sessions(null, 10).rows).toEqual([{ id: 'ses_two', folder: '/w/alpha', title: null, parent: null, at: 7 }]);
  });

  it('2. of a file that holds both, each once, the new copy first, and the ones left in the old tables', () => {
    const one = opencodeOne(file);
    one.session({ id: 'ses_both', directory: '/w/alpha', title: 'Before', at: 1 });
    one.session({ id: 'ses_old', directory: '/w/alpha', title: 'Only there', at: 2 });
    one.say('ses_old', [['user', 'still here']]);
    one.close();
    const two = opencodeTwo(file);
    two.session({ id: 'ses_both', directory: '/w/alpha', title: 'After', at: 9 });
    two.say('ses_both', [['user', 'moved']]);
    two.close();
    const s = store();
    for (const limit of [1, 2, 10]) expect(allSessions(s, limit).flat().sort()).toEqual(['ses_both', 'ses_old']);
    expect(s.sessions(null, 10).rows.find(r => r.id === 'ses_both')).toMatchObject({ title: 'After', at: 9 });
    expect([s.session('ses_both')?.title, s.session('ses_old')?.title, s.session('ses_none')]).toEqual(['After', 'Only there', null]);
    expect(allMessages(s, 'ses_both', 10).map(m => m.texts)).toEqual([['moved']]);
    expect(allMessages(s, 'ses_old', 10).map(m => m.texts)).toEqual([['still here']]);
  });

  it('2. a session copied without its messages keeps those of the old tables', () => {
    const one = opencodeOne(file);
    one.session({ id: 'ses_both', directory: '/w/alpha', title: 'Before', at: 1 });
    one.say('ses_both', [['user', 'said before']]);
    one.close();
    const two = opencodeTwo(file);
    two.session({ id: 'ses_both', directory: '/w/alpha', title: 'After', at: 9 });
    two.close();
    expect(allMessages(store(), 'ses_both', 10).map(m => m.texts)).toEqual([['said before']]);
  });

  it('3. a table of OpenCode 1.19 that bears a name of OpenCode 2 changes nothing', () => {
    const db = opencodeOne(file);
    db.raw.exec('CREATE TABLE session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)');
    db.session({ id: 'ses_one', directory: '/w/alpha', title: 'First', at: 5 });
    db.say('ses_one', [['user', 'hello']]);
    db.close();
    const s = store();
    expect(s.sessions(null, 10).rows.map(r => r.id)).toEqual(['ses_one']);
    expect(allMessages(s, 'ses_one', 10).map(m => m.texts)).toEqual([['hello']]);
  });

  it('4. by pages, each once, the last made first', () => {
    const db = opencodeOne(file);
    for (let i = 0; i < 25; i++) db.session({ id: `ses_${String(i).padStart(2, '0')}`, directory: '/w/alpha', title: 't', at: i });
    db.close();
    const pages = allSessions(store(), 10);
    expect(pages.map(p => p.length)).toEqual([10, 10, 5]);
    expect(pages.flat()).toEqual(Array.from({ length: 25 }, (_, i) => `ses_${String(24 - i).padStart(2, '0')}`));
  });
});

describe('what was said', () => {
  it('5. in OpenCode 1: the words of each, in order, no tool call, thought or added text', () => {
    const db = opencodeOne(file);
    db.session({ id: 'ses_one', directory: '/w/alpha', title: 'First', at: 5 });
    db.say('ses_one', [['user', 'fix it'], ['assistant', 'looking'], ['assistant', 'fixed']], { sameTime: true });
    db.part('ses_one', 1, { type: 'tool', tool: 'bash', state: { output: 'a tool gave this' } });
    db.part('ses_one', 1, { type: 'reasoning', text: 'a thought' });
    db.part('ses_one', 0, { type: 'text', text: 'a file, added by the program', synthetic: true });
    db.close();
    const s = store();
    for (const limit of [1, 2, 10]) {
      expect(allMessages(s, 'ses_one', limit).map(m => [m.role, m.texts]), `by ${limit}`).toEqual([['user', ['fix it']], ['assistant', ['looking']], ['assistant', ['fixed']]]);
    }
    expect(allMessages(s, 'ses_one', 10)[0].at).toBeGreaterThan(0);
    expect(allMessages(s, 'ses_one', 10)[1].data).toMatchObject({ role: 'assistant' });
  });

  it.each([['in session_part', false], ['in the message itself', true]])('5. in OpenCode 2, its texts kept %s', (_where, inline) => {
    const db = opencodeTwo(file);
    db.session({ id: 'ses_two', directory: '/w/alpha', title: 't', at: 5 });
    db.say('ses_two', [['user', 'fix it'], ['assistant', 'fixed']], { inline });
    db.other('ses_two', 'synthetic', { text: 'added by the program' });
    db.other('ses_two', 'agent-switched', { agent: 'plan' });
    db.close();
    const s = store();
    for (const limit of [1, 10]) expect(allMessages(s, 'ses_two', limit).map(m => [m.role, m.texts])).toEqual([['user', ['fix it']], ['assistant', ['fixed']]]);
  });

  it('5. nothing of a session that is not there', () => {
    opencodeOne(file).close();
    expect(store().messages('ses_none', null, 10)).toEqual({ rows: [], next: null });
  });
});

describe('a file that is not one', () => {
  it('6. is refused, with its reason', () => {
    expect(() => openSessionStore(file)).toThrow();
    fs.writeFileSync(file, 'not a database, by far: long enough to hold a header of a hundred bytes or more, and some more after it.');
    expect(() => openSessionStore(file)).toThrow();
    fs.rmSync(file);
    const db = new Database(file);
    db.exec('CREATE TABLE other (id text)');
    db.close();
    expect(() => openSessionStore(file)).toThrow('no table of sessions');
  });

  it('7. nothing can be written through it', () => {
    const db = opencodeOne(file);
    db.session({ id: 'ses_one', directory: '/w/alpha', title: 'First', at: 5 });
    db.close();
    const before = fs.readFileSync(file);
    const s = store();
    s.sessions(null, 10);
    s.messages('ses_one', null, 10);
    s.close();
    open = [];
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});
