import { describe, it, expect } from 'vitest';
import { didOf } from '../../src/lib/chat-did';
import type { ChatItem } from '../../src/types/electron';

/**
 * What a turn did, in a chat's focus on Home (src/lib/chat-did.ts), from its folded tool lines
 * (electron/services/chat-transcript.ts toolLine). Frame: 5.01 of design/b/shell-home.pen. Written before the code.
 * How it can fail:
 * 1. ten reads in a row are ten lines, or two reads around a command are one, out of their order;
 * 2. the same file read twice counts as two files;
 * 3. a single file shows its whole path, or a Windows one is not cut to its name;
 * 4. a delegation reads as a tool's raw name, or a second one to another agent is folded into the first;
 * 5. words, a divider or a note are lost or folded in;
 * 6. a tool nobody knows is hidden, or read as another.
 */

let n = 0;
const item = (kind: ChatItem['kind'], text: string): ChatItem => ({ id: `i${n += 1}`, n, sessionId: 's', at: null, kind, text });
const tools = (...texts: string[]) => didOf(texts.map(text => item('tool', text))).map(part => ('did' in part ? `${part.did}: ${part.text}` : part.item.text));

describe('didOf', () => {
  it('folds what is the same in a row, and keeps the order (1, 2)', () => {
    expect(tools('Read /p/a.ts', 'Read /p/b.ts', 'Read /p/a.ts', 'Bash: npm test', 'Read /p/c.ts'))
      .toEqual(['read: Read 2 files', 'ran: Ran npm test', 'read: Read c.ts']);
  });
  it('names one file by its name, on both systems (3)', () => {
    expect(tools('Edit C:\\code\\Inbox.tsx')).toEqual(['changed: Changed Inbox.tsx']);
    expect(tools('Write /p/a.ts', 'Edit /p/b.ts')).toEqual(['changed: Changed 2 files']);
  });
  it('says who was asked, one line each (4)', () => {
    expect(tools('delegate_task -> Frontend', 'delegate_task -> Backend', 'send_message -> QA'))
      .toEqual(['asked: Asked Frontend', 'asked: Asked Backend', 'asked: Wrote to QA']);
  });
  it('leaves everything else as it came (5, 6)', () => {
    const items = [item('user', 'Go'), item('tool', 'Grep: inbox'), item('text', 'Done'), item('tool', 'Frobnicate: x'), item('divider', 'session')];
    expect(didOf(items).map(part => ('did' in part ? `${part.did}: ${part.text}` : part.item.text))).toEqual(['Go', 'read: Searched inbox', 'Done', 'other: Frobnicate: x', 'session']);
  });
  it('keeps each command its own line (1)', () => {
    expect(tools('Bash: npm ci', 'Bash: npm test')).toEqual(['ran: Ran npm ci', 'ran: Ran npm test']);
  });
});
