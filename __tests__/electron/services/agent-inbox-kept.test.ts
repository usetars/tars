import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createAgentInbox, inboxJournalOf } from '../../../electron/services/agent-inbox';
import { refuseToRead } from '../../setup/unread-files';

/**
 * The agents' messages (~/.tars-private/agent-inbox.json) and their journal, while Tars cannot read one of them. It
 * goes on from agent-inbox.test.ts S7, under the rule of utils/kept-file.ts.
 *
 * Every way it can fail, written before the code (2026-12-26), on real files:
 * K1. One of the two cannot be read at the start: one message, or the fold at quit, writes over it or erases it.
 * K2. The next start, both read, leaves out what they held, or what was handed over while one of them could not be.
 * K3. A change the journal holds, of a message of the file, is lost.
 * K4. The journal refused for good, what is handed over is written nowhere, and each start loses its messages.
 */

let dir: string;
let file: string;
let giveBack: (() => void) | undefined;
const from = { kind: 'agent' as const, id: 'lead', name: 'Lead' };
const say = (text: string) => ({ sender: from, header: 'Message from agent "Lead" ("lead")', text });
/** A later millisecond at each look, so no two starts give the same id. */
let clock = Date.now();
const make = () => createAgentInbox({ file, now: () => ++clock });
const kept = (inbox: ReturnType<typeof make>) => inbox.list('w').map(e => [e.text, e.state]);
const readable = () => { giveBack?.(); giveBack = undefined; };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-inbox-unread-'));
  file = path.join(dir, 'private', 'agent-inbox.json');
  fs.mkdirSync(path.dirname(file), { mode: 0o700 });
  // One message in the file; its end and a second message in the journal, as a crash leaves them.
  const before = make();
  const first = before.add('w', say('in the file'));
  before.flush();
  before.typed(first, 'sess-1');
  before.add('w', say('in the journal'));
  for (const level of ['warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  readable();
  fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const HELD = [['in the file', 'typed'], ['in the journal', 'waiting']];
const MEANWHILE = ['handed meanwhile', 'waiting'];
/** In any order: what the journal held is read after the file. */
const inAnyOrder = (entries: string[][]) => [...entries].sort((a, b) => a[0].localeCompare(b[0]));

it('K1, K2, K3. the file cannot be read: neither is written over nor erased, and the next start has it all', () => {
  const [inFile, inJournal] = [fs.readFileSync(file), fs.readFileSync(inboxJournalOf(file))];
  giveBack = refuseToRead(file);
  const inbox = make();
  inbox.add('w', say('handed meanwhile'));
  inbox.flush();
  readable();
  expect(fs.readFileSync(file).equals(inFile)).toBe(true);
  // The journal took what was handed over, after what it held.
  expect(fs.readFileSync(inboxJournalOf(file)).subarray(0, inJournal.length).equals(inJournal)).toBe(true);
  expect(kept(make())).toEqual([...HELD, MEANWHILE]);
});

it('K1, K2, K3. the journal cannot be read: it is not erased, the file takes what is handed over, and the next start has it all', () => {
  const inJournal = fs.readFileSync(inboxJournalOf(file));
  giveBack = refuseToRead(inboxJournalOf(file));
  const inbox = make();
  inbox.add('w', say('handed meanwhile'));
  inbox.flush();
  readable();
  expect(fs.readFileSync(inboxJournalOf(file)).subarray(0, inJournal.length).equals(inJournal)).toBe(true);
  expect(inAnyOrder(kept(make()))).toEqual(inAnyOrder([...HELD, MEANWHILE]));
});

it('K4. the journal refused start after start: nothing handed over in any of them is lost', () => {
  giveBack = refuseToRead(inboxJournalOf(file));
  for (const text of ['handed first', 'handed second']) {
    const inbox = make();
    inbox.add('w', say(text));
    inbox.flush();
  }
  expect(kept(make()).map(([text]) => text)).toEqual(['in the file', 'handed first', 'handed second']);
  readable();
  expect(inAnyOrder(kept(make()))).toEqual(inAnyOrder([...HELD, ['handed first', 'waiting'], ['handed second', 'waiting']]));
});
