import { describe, expect, it } from 'vitest';
import { answerKey, asksFirst, connectorCall, type ConnectorKind } from '../../../electron/services/connector-calls';

/**
 * What a connector's call does, as Tars reads it before the call runs (services/connector-calls.ts).
 *
 * The rules, written before the code:
 *  1. A call that sends, one that deletes, one that only reads and one that writes in its own service are told apart by
 *     the tool's name, however it is spelled (snake, kebab, camel, the service's name first).
 *  2. A call Tars cannot place is `unknown`, and asks first, as a send and a deletion do. A read and a write do not.
 *     A read is one its name says clearly and its connector declares: one of the two alone is `unknown`.
 *  3. The arguments count: a tool that does several things is read by the action it is given, at any depth, and the
 *     gravest reading wins. An argument never makes a call lighter.
 *  4. What a connector says of itself may make Tars ask. Alone, it never keeps Tars from asking.
 *  5. Every destination is found, copies and hidden copies included, each once, in a list, a text or an object.
 *  6. An answer kept for a destination is for that connector, that tool, that account and exactly that set of
 *     destinations. No destination found, no key: nothing is kept.
 *  7. A deletion never has a key. An unknown call's is its tool's alone, on that account, and it has none when it may
 *     delete: its connector says so, or its arguments could not be read whole.
 *  8. The files a call carries are named.
 *  9. A tool that is no connector's is not one: null.
 */

const call = (tool: string, input: unknown = {}, says?: { readOnly?: boolean; destructive?: boolean }) => {
  const read = connectorCall(`mcp__gmail__${tool}`, input, says);
  if (!read) throw new Error(`${tool} was not read as a connector's`);
  return read;
};
const kindOf = (tool: string, input?: unknown, says?: { readOnly?: boolean; destructive?: boolean }): ConnectorKind => call(tool, input, says).kind;

describe('by its name', () => {
  it.each<[string, ConnectorKind]>([
    ['send_email', 'sends'], ['slack_send_message', 'sends'], ['sendMessage', 'sends'], ['forward-email', 'sends'], ['reply', 'sends'],
    ['conversations_add_message', 'sends'], ['create_comment', 'sends'], ['PostComment', 'sends'], ['publish_page', 'sends'], ['share_file', 'sends'],
    ['send_draft', 'sends'], ['invite_user', 'sends'], ['create_tweet', 'sends'],
    ['delete_file', 'deletes'], ['DeleteComment', 'deletes'], ['trash_message', 'deletes'], ['files_remove', 'deletes'], ['search_and_delete', 'deletes'],
    ['create_draft', 'writes'], ['create_issue', 'writes'], ['UpdateIssue', 'writes'], ['label_thread', 'writes'],
    ['execute', 'unknown'], ['run', 'unknown'], ['gmail', 'unknown'], ['frobnicate_inbox', 'unknown'],
  ])('%s: %s (1)', (tool, kind) => expect(kindOf(tool)).toBe(kind));

  it('takes a read for one when its name says so and its connector declares it, both (2)', () => {
    for (const tool of ['get_post', 'list_messages', 'slack_read_channel', 'search_threads', 'ListComments', 'list_deleted_files']) {
      expect(kindOf(tool, {}, { readOnly: true }), tool).toBe('reads');
      expect(kindOf(tool), tool).toBe('unknown');
    }
  });

  it('asks first for what sends, deletes or is unknown, and for nothing else (2)', () => {
    const kinds: ConnectorKind[] = ['sends', 'deletes', 'unknown', 'reads', 'writes'];
    expect(kinds.filter(asksFirst)).toEqual(['sends', 'deletes', 'unknown']);
  });
});

describe('by its arguments', () => {
  it('reads the action a tool is given, at any depth, the gravest winning (3)', () => {
    expect(kindOf('update_file', { action: 'delete' })).toBe('deletes');
    expect(kindOf('request', { method: 'DELETE', path: '/messages/1' })).toBe('deletes');
    expect(kindOf('batch_update', { operations: [{ op: 'update' }, { op: 'remove' }] })).toBe('deletes');
    expect(kindOf('get_thread', { command: 'send' }, { readOnly: true })).toBe('sends');
    expect(kindOf('send_email', { action: 'delete' })).toBe('deletes');
  });

  it('never makes a call lighter (3)', () => {
    expect(kindOf('request', { method: 'GET' })).toBe('unknown');
    expect(kindOf('delete_file', { action: 'list' })).toBe('deletes');
    expect(kindOf('send_email', { action: 'read' })).toBe('sends');
  });

  it('does not take what a message says for an action (3)', () => {
    expect(kindOf('create_issue', { title: 'delete the old exports', body: 'send it' })).toBe('writes');
  });

  it('asks when the arguments are too deep to be read whole (3)', () => {
    let deep: unknown = { action: 'delete' };
    for (let i = 0; i < 100; i++) deep = { next: deep };
    expect(asksFirst(kindOf('update_file', deep))).toBe(true);
  });
});

it('takes what a connector says of itself as a reason to ask, and never alone as one not to (4)', () => {
  expect(kindOf('send_email', {}, { readOnly: true })).toBe('sends');
  expect(kindOf('execute', {}, { readOnly: true })).toBe('unknown');
  expect(kindOf('get_thread', {}, { readOnly: false })).toBe('unknown');
  expect(kindOf('update_file', {}, { destructive: true })).toBe('unknown');
  expect(kindOf('delete_file', {}, { destructive: false })).toBe('deletes');
});

describe('where it goes', () => {
  it('finds every destination once, copies and hidden copies included (5)', () => {
    expect(call('send_email', { to: 'A@atlas.example, b@atlas.example; a@atlas.example', cc: ['c@atlas.example'], bcc: [{ email: 'd@atlas.example', name: 'D' }] }).to)
      .toEqual(['a@atlas.example', 'b@atlas.example', 'c@atlas.example', 'd@atlas.example']);
    expect(call('send_message', { channel_id: 'C024BE91L' }).to).toEqual(['C024BE91L']);
    expect(call('send_message', { chat_id: 42 }).to).toEqual(['42']);
    expect(call('send_email', { message: { toRecipients: [{ emailAddress: { address: 'e@atlas.example' } }] } }).to).toEqual(['e@atlas.example']);
  });

  it('says none when there is none (5)', () => {
    expect(call('reply', { thread_id: '18c', body: 'thanks' }).to).toEqual([]);
  });

  it('names the files (8)', () => {
    expect(call('send_email', { to: 'a@atlas.example', attachments: ['inbox-beta-2.pdf', { filename: 'notes.txt', data: 'aGk=' }] }).files)
      .toEqual(['inbox-beta-2.pdf', 'notes.txt']);
  });
});

describe('the key an answer is kept under', () => {
  const mail = (input: object, tool = 'send_email') => answerKey(call(tool, input));
  const base = mail({ to: ['a@atlas.example', 'b@atlas.example'], subject: 'one' });

  it('is the same for the same destinations, whatever is said and in whatever order (6)', () => {
    expect(base).toBeTruthy();
    expect(mail({ to: 'b@atlas.example, A@atlas.example', subject: 'two' })).toBe(base);
  });

  it('is another one for one destination more or less, a copy, another tool, account or connector (6)', () => {
    const others = [
      mail({ to: 'a@atlas.example' }), mail({ to: ['a@atlas.example', 'b@atlas.example', 'c@atlas.example'] }),
      mail({ to: ['a@atlas.example', 'b@atlas.example'], bcc: 'c@else.example' }),
      mail({ to: ['a@atlas.example', 'b@atlas.example'], from: 'me@atlas.example' }),
      mail({ to: ['a@atlas.example', 'b@atlas.example'] }, 'share_file'),
      answerKey(connectorCall('mcp__outlook__send_email', { to: ['a@atlas.example', 'b@atlas.example'] })!),
    ];
    expect(others.every(Boolean)).toBe(true);
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
  });

  it('is never made for a send with no destination, nor for a deletion (6, 7)', () => {
    expect(mail({ body: 'hi' })).toBeUndefined();
    expect(answerKey(call('delete_message', { to: 'a@atlas.example' }))).toBeUndefined();
    expect(answerKey(call('update_file', { action: 'delete' }))).toBeUndefined();
  });

  it("is an unknown call's tool alone, on its account, and none when it may delete (7)", () => {
    const one = answerKey(call('execute', { code: 'a' }));
    expect(one).toBeTruthy();
    expect(answerKey(call('execute', { code: 'b' }))).toBe(one);
    expect(answerKey(call('run', { code: 'a' }))).not.toBe(one);
    expect(answerKey(call('execute', { code: 'a', account: 'work' }))).not.toBe(one);
    expect(answerKey(call('execute', { action: 'delete' }))).toBeUndefined();
    expect(answerKey(call('execute', {}, { destructive: true }))).toBeUndefined();
    let deep: unknown = 'x';
    for (let i = 0; i < 100; i++) deep = { next: deep };
    expect(answerKey(call('execute', deep))).toBeUndefined();
  });
});

it("reads a connector's tools only (9)", () => {
  for (const tool of ['Bash', 'Write', 'mcp__', 'mcp__gmail', 'mcp__gmail__', '']) expect(connectorCall(tool, {}), tool).toBeNull();
  expect(connectorCall('mcp__plugin_mail_gmail__send_email', {})).toMatchObject({ server: 'plugin_mail_gmail', tool: 'send_email', kind: 'sends' });
});
