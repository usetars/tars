import { isUtf8 } from 'node:buffer';

/**
 * A service's key taken out of what the service answered, before an agent gets it: a service may repeat the key it was
 * sent. Used by the OpenAI bridge on every answer that is no model's (openai-bridge.ts).
 *
 * Every exact copy is replaced. Where the key is there in another form (escaped, percent-encoded, base64, hex, other
 * capitals, broken by spaces), nothing of the answer is given: null. A part of a key a service chose to show is not told
 * from any other text: a service's refusal of its key (401) is said in Tars's own words for that.
 *
 * Its failures: __tests__/electron/services/bridge-vendors.test.ts, W5 and W15.
 */

const REPLACED = '<key>';
/** The shortest piece of an encoded key that is looked for: a shorter one is in ordinary text. */
const MIN_ENCODED = 8;

/** The text with every copy of the key taken out, or null when it still holds the key in another form. */
export function withoutKey(text: string, key: string | null): string | null {
  if (!key) return text;
  const out = text.split(key).join(REPLACED);
  return holdsKey(out, key) ? null : out;
}

/** An answer's bytes as text, or null when they are not plain UTF-8: a NUL is another encoding's, or no text. */
export function plainText(body: Buffer, contentEncoding?: string): string | null {
  if (contentEncoding && contentEncoding.trim().toLowerCase() !== 'identity') return null;
  return body.includes(0) || !isUtf8(body) ? null : body.toString('utf8');
}

const codePoint = (whole: string, n: number): string => (n <= 0x10ffff ? String.fromCodePoint(n) : whole);
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** One layer of escaping undone: JSON's and JavaScript's, a URL's, an HTML page's. */
function unescaped(text: string): string {
  return text
    .replace(/\\u([0-9a-f]{4})|\\x([0-9a-f]{2})/gi, (whole, u, x) => codePoint(whole, parseInt(u ?? x, 16)))
    .replace(/\\(.)/g, '$1')
    .replace(/%([0-9a-f]{2})/gi, (whole, h) => codePoint(whole, parseInt(h, 16)))
    .replace(/&#x([0-9a-f]{1,6});|&#(\d{1,7});/gi, (whole, h, d) => codePoint(whole, h ? parseInt(h, 16) : Number(d)))
    .replace(/&(amp|lt|gt|quot|apos);/g, (_whole, name) => ENTITIES[name]);
}

/** The part of the key's base64 that does not depend on what surrounds it, for each of its three alignments. */
function base64Of(key: string): string[] {
  return [0, 1, 2].map((before) => {
    const coded = Buffer.concat([Buffer.alloc(before), Buffer.from(key)]).toString('base64').replace(/=+$/, '');
    const whole = (before + Buffer.byteLength(key)) % 3 === 0;
    return coded.slice(before === 0 ? 0 : before + 1, whole ? undefined : -1);
  });
}

function holdsKey(text: string, key: string): boolean {
  const forms: string[] = [text];
  for (let i = 0; i < 3; i++) forms.push(unescaped(forms[i]));
  if (forms.some((form) => form.includes(key) || form.replace(/\s+/g, '').includes(key))) return true;
  const long = (piece: string) => piece.length >= MIN_ENCODED;
  if (long(key) && forms.some((form) => form.toLowerCase().includes(key.toLowerCase()))) return true;
  const dense = text.replace(/\s+/g, '');
  const hex = Buffer.from(key).toString('hex');
  if (long(hex) && dense.toLowerCase().includes(hex)) return true;
  const standard = dense.replace(/-/g, '+').replace(/_/g, '/');
  return base64Of(key).some((piece) => long(piece) && standard.includes(piece));
}
