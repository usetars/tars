import { describe, expect, it } from 'vitest';
import { answerKey, asksFirst, connectorCall, whatNameSays, type ConnectorKind } from '../../../electron/services/connector-calls';

/**
 * What a connector's call does, as Tars reads it before the call runs (services/connector-calls.ts).
 *
 * The rules, written before the code:
 *  1. The tool's name says one of four things, however it is spelled (snake, kebab, camel, the connector's name first):
 *     it reads, it sends (publishes, invites, shares), it deletes, or it is of the rest. A read is a name that starts by
 *     get, list, search, read, view, describe, fetch or find, and says nothing else: a mixed one (`get_or_create`) is
 *     of the rest, and one that also sends or deletes is that, the gravest winning.
 *  2. A read goes. Anything else asks first.
 *  3. The arguments count: a tool that does several things is read by the action it is given, at any depth, and the
 *     gravest reading wins. An argument never makes a call lighter.
 *  4. What a connector says of itself may make Tars ask, never keep it from asking.
 *  5. Every destination is found, copies and hidden copies included, each once, in a list, a text or an object.
 *  6. An answer kept for a destination is for that connector, that tool, that account and exactly that set of
 *     destinations. No destination found, no key: nothing is kept.
 *  7. A deletion never has a key. The rest's is its tool's alone, on that account, and it has none when it may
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

/** The names of tools, invented, with their connector's own: what each says it does. The table to read first. */
const NAMES: Array<[kind: ConnectorKind, server: string, tools: string]> = [
  // It reads, and says so first.
  ['reads', 'depot', 'get_crate list_crates search_shelves read_ledger view_lantern describe_kinds fetch_entry find_nodes'],
  ['reads', 'depot', 'GetCrate listCrates search-shelves ViewLanternGlass'],
  ['reads', 'depot', 'get_shelf_message list_crate_comments ReadShelfPosts list_deleted_crates search_and_fetch_crates'],
  // The connector's own name before it changes nothing.
  ['reads', 'my_North_Depot', 'depot_read_ledger depot_find_crates'],
  ['reads', 'kettle', 'kettle-fetch kettle-search'],
  ['reads', 'find_depot', 'find_crates'],
  ['reads', 'post_room', 'post_get_crate post_room_list_shelves'],

  // It sends, publishes, invites or shares.
  ['sends', 'depot', 'send_crate sendCrate resend-crate depot_send_crate forward_ledger reply_to_shelf'],
  ['sends', 'depot', 'crates_add_message shelf_postNote PostShelfNote EditCrateComment add_shelf_comment create_crate_comments'],
  ['sends', 'depot', 'publish_ledger broadcast_lantern notify_keepers invite_keeper respond_to_keeper ShareLantern'],
  ['sends', 'depot', 'read_and_reply_to_crate get_or_send_crate get_crate_share_link'],
  // A connector named after what it sends: the word still counts.
  ['sends', 'post_room', 'post_keeper'],
  ['sends', 'share_depot', 'share_get_crate'],

  // It deletes: over anything else its name says.
  ['deletes', 'depot', 'DeleteCrate delete_crate_comment remove_shelf crates_remove trash_ledger purge_lanterns clear_shelf'],
  ['deletes', 'depot', 'search_and_delete_crates getAndRemoveCrate delete_sent_crates'],

  // Everything else: it writes in its own service, or its name does not say.
  ['rest', 'depot', 'CreateCrate UpdateShelf MergeLedgers RetrieveCrates BulkUpdateShelf create_or_update_crate push_crates fork_ledger'],
  ['rest', 'depot', 'create_crate_draft draft_crate_reply label_crate_message archive_shelf_message ResolveCrateComment'],
  ['rest', 'depot', 'write_ledger edit_ledger move_crate tidy lantern_records query_ledger run_lantern apply_polish'],
  // Mixed: what comes with the read counts.
  ['rest', 'depot', 'get_or_create_crate getOrCreateCrate find_and_update_shelf fetch_then_store_crate search_replace_crate read_write_ledger get_and_frobnicate'],
  // The read is not what it does first, or is no verb there.
  ['rest', 'depot', 'mark_crate_as_read close_crate_view cancel_crate_search create_crate_list refund_crate_list lantern_get_crate update_crate_search'],
  ['rest', 'depot', 'depot frobnicate_shelf getset readwrite _ 42'],
];

describe('by its name', () => {
  it.each(NAMES.flatMap(([kind, server, tools]) => tools.split(' ').map((tool) => [tool, server, kind] as const)))('%s of %s: %s (1)', (tool, server, kind) => {
    expect(whatNameSays(tool, server)).toBe(kind);
    expect(connectorCall(`mcp__${server}__${tool}`, {})?.kind).toBe(kind);
  });

  it('asks first for all but a read (2)', () => {
    const kinds: ConnectorKind[] = ['reads', 'rest', 'sends', 'deletes'];
    expect(kinds.filter(asksFirst)).toEqual(['rest', 'sends', 'deletes']);
  });
});

describe('by its arguments', () => {
  it('reads the action a tool is given, at any depth, the gravest winning (3)', () => {
    expect(kindOf('update_file', { action: 'delete' })).toBe('deletes');
    expect(kindOf('lantern', { method: 'DELETE', path: '/messages/1' })).toBe('deletes');
    expect(kindOf('batch_update', { operations: [{ op: 'update' }, { op: 'remove' }] })).toBe('deletes');
    expect(kindOf('get_crate', { command: 'send' })).toBe('sends');
    expect(kindOf('search_shelves', { action: 'create' })).toBe('rest');
    expect(kindOf('search_shelves', { action: 'list' })).toBe('reads');
    expect(kindOf('send_email', { action: 'delete' })).toBe('deletes');
  });

  it('never makes a call lighter (3)', () => {
    expect(kindOf('lantern', { method: 'GET' })).toBe('rest');
    expect(kindOf('delete_file', { action: 'list' })).toBe('deletes');
    expect(kindOf('send_email', { action: 'read' })).toBe('sends');
  });

  it('does not take what a message says for an action (3)', () => {
    expect(kindOf('create_crate', { title: 'delete the old exports', body: 'send it' })).toBe('rest');
    expect(kindOf('search_shelves', { query: 'delete' })).toBe('reads');
  });

  it('asks when the arguments are too deep to be read whole (3)', () => {
    let deep: unknown = { action: 'delete' };
    for (let i = 0; i < 100; i++) deep = { next: deep };
    expect(kindOf('get_crate', deep)).toBe('rest');
  });
});

it('takes what a connector says of itself as a reason to ask, never as one not to (4)', () => {
  expect(kindOf('send_email', {}, { readOnly: true })).toBe('sends');
  expect(kindOf('tidy', {}, { readOnly: true })).toBe('rest');
  expect(kindOf('get_crate', {}, { readOnly: false })).toBe('rest');
  expect(kindOf('get_crate', {}, { destructive: true })).toBe('rest');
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

  it("is the tool alone for the rest, on its account, and none when it may delete (7)", () => {
    const one = answerKey(call('tidy', { code: 'a' }));
    expect(one).toBeTruthy();
    expect(answerKey(call('tidy', { code: 'b' }))).toBe(one);
    expect(answerKey(call('run', { code: 'a' }))).not.toBe(one);
    expect(answerKey(call('tidy', { code: 'a', account: 'work' }))).not.toBe(one);
    expect(answerKey(call('tidy', { action: 'delete' }))).toBeUndefined();
    expect(answerKey(call('tidy', {}, { destructive: true }))).toBeUndefined();
    let deep: unknown = 'x';
    for (let i = 0; i < 100; i++) deep = { next: deep };
    expect(answerKey(call('tidy', deep))).toBeUndefined();
  });
});

it("reads a connector's tools only (9)", () => {
  for (const tool of ['Bash', 'Write', 'mcp__', 'mcp__gmail', 'mcp__gmail__', '']) expect(connectorCall(tool, {}), tool).toBeNull();
  expect(connectorCall('mcp__plugin_mail_gmail__send_email', {})).toMatchObject({ server: 'plugin_mail_gmail', tool: 'send_email', kind: 'sends' });
});
