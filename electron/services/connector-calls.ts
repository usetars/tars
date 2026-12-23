/**
 * What a connector's call does, read before it runs (BAC-1134): it reads, it sends something to someone, it deletes, or
 * it is of the rest. Only a read goes without the person being asked.
 *
 * Read from the tool's name (whatNameSays) and from the action its arguments give, the gravest reading winning. What a
 * connector says of itself may make Tars ask, never keep it from asking. This module holds no answer and asks nothing:
 * it says what a call is, where it goes, and the key an answer may be kept under.
 */

export type ConnectorKind = 'reads' | 'rest' | 'sends' | 'deletes';

/** What the connector declares of the tool, when Tars has it: MCP's readOnlyHint and destructiveHint. */
export type ConnectorSays = { readOnly?: boolean; destructive?: boolean };

export type ConnectorCall = {
  server: string;
  tool: string;
  kind: ConnectorKind;
  /** Every destination, copies included, each once, in order; empty when the call names none. */
  to: string[];
  /** The account it acts as, when the call names one. */
  account: string[];
  /** The files it carries, by the name the call gives them. */
  files: string[];
  /** It may delete, for all Tars can tell: no answer about it is kept. */
  mayDelete: boolean;
};

const words = (list: string) => new Set(list.split(' '));
const DELETES = words('delete remove destroy erase purge trash drop wipe clear empty unlink revoke');
const SENDS = words('send resend forward publish broadcast notify invite share');
/** A verb, or the name of the thing: a send, unless a word before it says otherwise (HANDLES, READS, a draft). */
const SENT_THINGS = words('post reply respond comment message email mail tweet dm announce announcement invitation');
const READS = words('get list search read view describe fetch find');
/** What is done to a message without sending one. */
const HANDLES = words('label unlabel tag untag mark star unstar archive unarchive move copy resolve unresolve pin unpin export download count open close');
/** Verbs that make a read's name a mixed one, wherever they are. */
const CHANGES = words('create update upsert edit add set save store move rename upload insert append write replace copy duplicate merge import sync execute apply enable disable assign');
/** What joins two verbs: each side is read by itself. */
const JOINS = words('and or then');

/** The arguments that name what a tool of several uses does. */
const ACTIONS = words('action operation op method command verb mutation');
const DESTINATIONS = words('to cc bcc recipient recipients torecipients ccrecipients bccrecipients channel channels channelid channelids channelname chat chatid '
  + 'conversation conversationid room roomid user users userid userids email emails address addresses emailaddress phone phonenumber attendee attendees '
  + 'invitee invitees webhook webhookurl group groupid audience');
const ACCOUNTS = words('from account accountid workspace workspaceid mailbox sender profile');
const FILES = words('attachment attachments file files filepath filepaths filename document documents');
/** In an object that is a destination or a file, the fields that name it. */
const NAMED_BY = words('email address emailaddress id name filename path filepath username phone');

/** How deep and how wide arguments are read. Past it Tars has not read them whole, and says it cannot tell. */
const MAX_DEPTH = 20;
const MAX_VALUES = 20_000;

/** `sendMessage`, `send-message` and `HTTPSend` as words. */
function wordsOf(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

const GRAVITY: Record<ConnectorKind, number> = { reads: 0, rest: 1, sends: 2, deletes: 3 };

/**
 * What a tool's name says it does: the one rule on names.
 *
 * - `deletes`: one of its words deletes.
 * - `sends`: one of its words sends, publishes, invites or shares; or it names a message, a comment or a post, unless a
 *   word before says it is read, drafted, or only put in order.
 * - `reads`: its first word, after the connector's own name, is one of READS, and no other word changes anything.
 * - `rest`: anything else, a name Tars does not understand included.
 *
 * A name that joins two (`get_or_create`) is the gravest of them, so a read joined to anything but a read is no read.
 */
export function whatNameSays(tool: string, server = ''): ConnectorKind {
  const all = wordsOf(tool);
  const own = new Set(wordsOf(server));
  let first = 0;
  while (own.has(all[first]) && !READS.has(all[first])) first++;
  if (!READS.has(all[first])) first = 0;
  const parts: string[][] = [[]];
  all.forEach((word, at) => {
    if (JOINS.has(word)) parts.push([]);
    // The connector's own name before a read says nothing, but for a word of it that deletes or sends.
    else if (at >= first || DELETES.has(word) || SENDS.has(word)) parts[parts.length - 1].push(word);
  });
  return parts.map(partSays).reduce((gravest, kind) => (GRAVITY[kind] > GRAVITY[gravest] ? kind : gravest));
}

function partSays(part: string[]): ConnectorKind {
  if (part.some((w) => DELETES.has(w))) return 'deletes';
  if (part.some((w) => SENDS.has(w))) return 'sends';
  const thing = part.findIndex((w) => SENT_THINGS.has(w) || SENT_THINGS.has(w.replace(/s$/, '')));
  if (thing >= 0 && !part.includes('draft') && !part.slice(0, thing).some((w) => READS.has(w) || HANDLES.has(w))) return 'sends';
  return READS.has(part[0]) && !part.some((w) => CHANGES.has(w)) ? 'reads' : 'rest';
}

const keyOf = (field: string) => field.toLowerCase().replace(/[^a-z0-9]/g, '');

type Read = { actions: string[]; to: string[]; account: string[]; files: string[]; whole: boolean };

/** The texts a destination, an account or a file is given as: a text, a number, a list, an object that names it. */
function namesIn(value: unknown, depth = 0): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (typeof value === 'number') return [String(value)];
  if (depth > 4 || !value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap((v) => namesIn(v, depth + 1));
  const fields = Object.entries(value);
  // The address alone when there is one: a name beside it is not where the message goes.
  const address = fields.filter(([k]) => ['email', 'address', 'emailaddress'].includes(keyOf(k)));
  return (address.length ? address : fields.filter(([k]) => NAMED_BY.has(keyOf(k)))).flatMap(([, v]) => namesIn(v, depth + 1));
}

function readInput(input: unknown): Read {
  const out: Read = { actions: [], to: [], account: [], files: [], whole: true };
  const left: Array<{ value: unknown; depth: number }> = [{ value: input, depth: 0 }];
  let seen = 0;
  for (let next = left.shift(); next; next = left.shift()) {
    const { value, depth } = next;
    if (!value || typeof value !== 'object') continue;
    if (depth > MAX_DEPTH || ++seen > MAX_VALUES) { out.whole = false; break; }
    for (const [field, inner] of Object.entries(value)) {
      const key = Array.isArray(value) ? '' : keyOf(field);
      if (ACTIONS.has(key) && typeof inner === 'string') out.actions.push(inner);
      if (DESTINATIONS.has(key)) out.to.push(...namesIn(inner));
      else if (ACCOUNTS.has(key)) out.account.push(...namesIn(inner));
      else if (FILES.has(key)) out.files.push(...namesIn(inner));
      left.push({ value: inner, depth: depth + 1 });
    }
  }
  return out;
}

/** Each destination once: a list written as one text cut at its commas, an address in lower case. */
function destinations(given: string[]): string[] {
  const each = given.flatMap((text) => (text.includes('@') ? text.split(/[,;]/) : [text])).map((t) => t.trim()).filter(Boolean);
  return [...new Set(each.map((t) => (t.includes('@') ? t.toLowerCase() : t)))];
}

/** A connector's call, by the name Claude Code gives its tool (`mcp__<server>__<tool>`), or null for any other tool. */
export function connectorCall(toolName: string, input: unknown, says: ConnectorSays = {}): ConnectorCall | null {
  const name = /^mcp__(.+?)__(.+)$/.exec(toolName);
  if (!name) return null;
  const [, server, tool] = name;
  const read = readInput(input);
  let kind = whatNameSays(tool, server);
  // An action only makes a call graver: `list` given to a tool that deletes does not make it a read.
  for (const action of read.actions) {
    const said = whatNameSays(action);
    if (GRAVITY[said] > GRAVITY[kind]) kind = said;
  }
  if (kind === 'reads' && (says.readOnly === false || says.destructive === true || !read.whole)) kind = 'rest';
  return {
    server, tool, kind,
    to: destinations(read.to),
    account: [...new Set(read.account)].sort(),
    files: [...new Set(read.files)],
    mayDelete: kind === 'deletes' || says.destructive === true || !read.whole,
  };
}

/** Whether the person is asked before this call runs. */
export function asksFirst(kind: ConnectorKind): boolean {
  return kind !== 'reads';
}

/**
 * What an answer to this call may be kept under, when the owner has answers kept: for a send, this connector, this
 * tool, this account and exactly this set of destinations; for the rest, this tool on this account. Undefined
 * when no answer is ever kept: a call that deletes or may delete, a send that names no destination.
 */
export function answerKey(call: ConnectorCall): string | undefined {
  if (call.mayDelete || !asksFirst(call.kind)) return undefined;
  if (call.kind === 'sends' && call.to.length === 0) return undefined;
  return JSON.stringify([call.kind, call.server, call.tool, call.account, call.kind === 'sends' ? [...call.to].sort() : []]);
}
