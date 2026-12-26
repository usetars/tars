import * as http from 'http';
import * as crypto from 'crypto';
import { Readable } from 'stream';
import { OPENAI_BRIDGE_PORT } from '../constants';
import { bridgeAuthorized } from './bridge-token';
import { readAppSettingsFromDisk, isValidOpenAIBaseUrl } from '../providers/cli-provider';
import { plainText, withoutKey } from './key-out-of-answer';
import type { AppSettings } from '../types';

/**
 * WHY THIS FILE EXISTS
 *
 * Some vendors are OpenAI-compatible only - /chat/completions, no
 * /v1/messages (Venice, confirmed against docs.venice.ai; NVIDIA and Nous,
 * against theirs; Qwen, whose key alone opens only that one; any endpoint a user
 * points "Custom OpenAI-compatible" at, by definition). The claude binary
 * only ever speaks the Anthropic Messages wire format, so reaching them needs
 * a translator sitting between. This is that translator, both directions,
 * streaming and not - one process serving every such vendor, not one file per
 * vendor the way this started (see git history: it began as venice-shim.ts,
 * hardcoded to a single upstream, before the "custom" provider gave a second
 * caller the identical problem).
 *
 * WHY ONE SERVER FOR EVERY VENDOR, ADDRESSED BY PATH
 *
 * Three ways to tell the bridge which upstream a request is for: a port per
 * vendor, a header per vendor, or a path segment per vendor. A port per
 * vendor means allocating and reserving one for every future OpenAI-only
 * provider, and a sandboxed/E2E instance running beside the real app would
 * need its own block of them too - VENICE_SHIM_PORT was already one such
 * reservation for a single vendor. A header would work, but the claude binary
 * does not expose a way to add an arbitrary custom header to the request it
 * makes to ANTHROPIC_BASE_URL, only the two it already sends (`x-api-key` and
 * whatever ANTHROPIC_AUTH_TOKEN produces) - there is nowhere to put a vendor
 * id. A path segment costs nothing: ANTHROPIC_BASE_URL becomes
 * `http://127.0.0.1:<port>/<vendor>` (the claude binary appends `/v1/messages`
 * itself, same as every direct provider already relies on), and the vendor
 * falls out of the first path segment with no extra plumbing. So: one server,
 * one port, upstreams looked up by path segment in the UPSTREAMS map below.
 *
 * WHY IT IS ITS OWN SERVER, NOT A ROUTE UNDER /api/*
 *
 * api-server.ts guards every /api/* route with `Authorization: Bearer
 * <token>`, except exactly four paths (see its own comment and CLAUDE.md's
 * Backend Agent rules - that count is a hard invariant, not a suggestion).
 * The claude binary does not send an Authorization header to whatever
 * ANTHROPIC_BASE_URL points at by default; it sends `x-api-key`. Putting this behind /api/* would mean
 * either breaking that invariant with a fifth exemption, or the bridge would
 * 401 those requests before its own handler ever ran. So this runs as a
 * second, separate, loopback-only http.Server, and authenticates the same way
 * in spirit, for every upstream alike: it requires a token of its own
 * (services/bridge-token.ts, 0600 in ~/.tars-private), as a Bearer or as
 * `x-api-key`. Until 2.0.4 it took Tars's local API token, so every agent on
 * the bridge held the token that opens Tars's API (the Audit's L3 on #466). Each provider that routes through here
 * (venice, qwen, nvidia, nous-portal, custom-openai) hands it to the PTY as
 * ANTHROPIC_AUTH_TOKEN, the Bearer, since an API key in its environment is
 * asked about at launch (keyProviderEnv). The real vendor key never leaves
 * this process: it is read from the settings' secrets per request and attached
 * only to the outbound call to that vendor, never handed to the claude
 * binary.
 *
 * WHAT IS TRANSLATED
 *
 * Request: system prompt, message content blocks (text/image/tool_use/
 * tool_result), tools + tool_choice, streaming flag. Response: content
 * blocks, stop_reason, usage, and for streaming, Anthropic's block-delta SSE
 * events synthesized from OpenAI's chat-completion-chunk deltas.
 *
 * Left out on purpose, because a coding agent's turn loop does not exercise
 * them and the other alt providers already ship without them: prompt
 * caching (cache_control), the Batches API, PDF blocks, extended-thinking
 * blocks (dropped rather than round-tripped - OpenAI has no wire equivalent
 * and the turn loop does not need them echoed back), citations, and
 * tool_choice beyond auto/any/none/tool.
 *
 * /v1/messages/count_tokens: the claude binary preflights every turn with
 * this and an OpenAI-compatible vendor, by definition, has no equivalent
 * endpoint. Ollama hits the identical gap by returning 404, which multiple
 * users report makes Ollama's own server degrade into escalating 500s
 * (ollama/ollama#13949). Since this bridge is Tars's own code, the fix here
 * is simpler than working around a third party: just answer the preflight,
 * with a coarse characters/4 estimate, rather than 404ing and hoping the CLI
 * tolerates it.
 */

/** One entry per OpenAI-only vendor this bridge serves, keyed by the path
 *  segment ANTHROPIC_BASE_URL is pointed at (see providers/venice-provider.ts,
 *  providers/custom-openai-provider.ts). `resolveApiKey` returning null means
 *  "send no Authorization header" (some self-hosted OpenAI-compatible servers
 *  take none) rather than a hard failure - only a missing base URL is fatal,
 *  which is what a vendor whose key is gone resolves to. */
interface BridgeUpstream {
  /** As Settings names it, for what an agent is told. */
  name: string;
  resolveBaseUrl(settings: Partial<AppSettings>): string | null;
  /** A vendor with two addresses, a key working at one only: the other one, and its key's setting. It is sent a
   *  conversation only once it said that it takes the key (addressFor). */
  second?: { baseUrl: string; keyField: keyof AppSettings };
  resolveApiKey(settings: Partial<AppSettings>): string | null;
}

const UPSTREAMS: Record<string, BridgeUpstream> = {
  venice: {
    name: 'Venice AI',
    resolveBaseUrl: () => 'https://api.venice.ai/api/v1',
    resolveApiKey: (s) => s.veniceApiKey || null,
  },
  // The three below: addresses from each vendor's own documentation, read on 2026-12-26.
  nvidia: {
    name: 'NVIDIA NIM',
    resolveBaseUrl: (s) => (s.nvidiaApiKey ? 'https://integrate.api.nvidia.com/v1' : null),
    resolveApiKey: (s) => s.nvidiaApiKey || null,
  },
  nous: {
    name: 'Nous Portal',
    resolveBaseUrl: (s) => (s.nousPortalApiKey ? 'https://inference-api.nousresearch.com/v1' : null),
    resolveApiKey: (s) => s.nousPortalApiKey || null,
  },
  // Alibaba Cloud Model Studio. A key works in the region it was made in and is refused elsewhere (401), and does not
  // say which: the international address is asked, then the Chinese one.
  qwen: {
    name: 'Qwen',
    resolveBaseUrl: (s) => (s.qwenApiKey ? 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' : null),
    second: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', keyField: 'qwenApiKey' },
    resolveApiKey: (s) => s.qwenApiKey || null,
  },
  custom: {
    name: 'Your custom server',
    // User-supplied, so it is trimmed of trailing slashes the same way every
    // other base-url field in this codebase is, and validated (protocol +
    // parses at all) before it is ever handed to fetch(); see
    // isValidOpenAIBaseUrl in providers/cli-provider.ts, which
    // custom-openai-provider.ts also uses to decide whether to wire this
    // upstream up at all.
    // Re-validated here, not only in Settings: app-settings.json is a plain
    // file on disk and can be edited around the screen that wrote it, and
    // whatever this returns is called with the stored vendor key attached.
    // This is the last point before fetch(), so it is the one that has to hold.
    resolveBaseUrl: (s) => {
      const raw = s.customOpenAIBaseUrl ? s.customOpenAIBaseUrl.replace(/\/+$/, '') : '';
      return raw && isValidOpenAIBaseUrl(raw) ? raw : null;
    },
    resolveApiKey: (s) => s.customOpenAIApiKey || null,
  },
};

/** The address that took each vendor's key, for that key alone: a print of it is kept, never the key. */
const taken = new Map<string, { print: string; baseUrl: string }>();

const printOf = (key: string) => crypto.createHash('sha256').update(key).digest('hex');

/** How long an address has to say whether it takes a key. */
const KEY_QUESTION_MS = 15_000;

/** `took` is false where the first address said nothing of the key; `unsaid`, the first refused it and the second said neither yes nor no. */
type Address = { baseUrl: string; took: boolean } | { refused: true } | { unsaid: true };

/**
 * The address of a two-address vendor a conversation goes to: the one kept, or the first to answer its list of models,
 * a request that carries the key and no conversation. The second is asked only when the first refuses the key (401),
 * and is never the answer until it said yes itself (HQ's rule of 26/12). Any other answer of the first, or none, says
 * nothing of the key: the conversation goes there. Nobody has seen what the vendor answers there to a real key.
 */
async function addressFor(upstreamId: string, baseUrls: string[], apiKey: string, signal?: AbortSignal): Promise<Address> {
  const kept = taken.get(upstreamId);
  if (kept?.print === printOf(apiKey)) return { baseUrl: kept.baseUrl, took: true };
  taken.delete(upstreamId);
  const limit = AbortSignal.timeout(KEY_QUESTION_MS);
  for (const [i, baseUrl] of baseUrls.entries()) {
    const nothingSaid: Address = i === 0 ? { baseUrl, took: false } : { unsaid: true };
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      return nothingSaid;
    }
    await res.body?.cancel();
    if (res.ok) {
      keepAddress(upstreamId, apiKey, baseUrl);
      return { baseUrl, took: true };
    }
    if (res.status !== 401) return nothingSaid;
  }
  return { refused: true };
}

const keepAddress = (upstreamId: string, apiKey: string, baseUrl: string) => taken.set(upstreamId, { print: printOf(apiKey), baseUrl });

/** A key a request's header takes. One that does not fit never reaches fetch, whose error quotes it. */
const fitsHeader = (key: string) => /^[\x20-\x7e]+$/.test(key);

const keyRefused = (name: string) => `Key refused: ${name} does not take the key set in Tars. Paste another in Settings, AI providers, ${name}.`;

const secondUnsaid = (name: string) =>
  `${name}'s international address refused the key set in Tars, and its address in China has not said that it takes it. Try again in a moment, or check the key in Settings, AI providers.`;

/** What is read of an answer that is no success, and how much of its words an agent is given. */
const FAILURE_BYTES = 256 * 1024;
const FAILURE_MS = 10_000;
const FAILURE_WORDS = 2000;

/** A vendor's words for an agent, without the key; null when Tars cannot make sure it is not in them. */
function cleanWords(text: string, apiKey: string | null): string | null {
  const clean = withoutKey(text, apiKey);
  return clean === null ? null : clean.trim().slice(0, FAILURE_WORDS);
}

/** What a vendor answered in place of a model, read whole: null when it is too long, cut, not text, or may hold the key. */
async function wordsOf(upstream: Response, apiKey: string | null): Promise<string | null> {
  const reader = upstream.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  let whole = true;
  const stop = () => { whole = false; reader.cancel().catch(() => { /* gone already */ }); };
  const timer = setTimeout(stop, FAILURE_MS);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > FAILURE_BYTES) { stop(); break; }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  const text = whole ? plainText(Buffer.concat(chunks)) : null;
  return text === null ? null : cleanWords(text, apiKey);
}

/** What happened, then the vendor's words for it (wordsOf). */
function because(what: string, words: string | null): string {
  if (words === null) return `${what}. Its words are not shown: Tars could not make sure that the key is not in them.`;
  return words ? `${what}: ${words}` : `${what}, with no reason.`;
}

/** What an agent is told of an answer that is no success. */
async function failureOf(upstreamId: string, upstream: Response, apiKey: string | null): Promise<string> {
  const { name } = UPSTREAMS[upstreamId];
  // A refused key in Tars's words alone: a vendor may show a part of it. The user's own server may mean something else.
  if (upstream.status === 401 && upstreamId !== 'custom') {
    await upstream.body?.cancel();
    return keyRefused(name);
  }
  const words = await wordsOf(upstream, apiKey);
  if (upstream.status !== 403) return because(`${name} answered HTTP ${upstream.status}`, words);
  return `${because(`${name} refused the request (HTTP 403)`, words)} Look at its key in Settings, AI providers, and at what your account there may use.`;
}

/**
 * Whether a vendor takes the key Settings holds under `field`, for Settings to say. Asked without a conversation, and
 * only of a vendor with two addresses; 'unknown' for any other field, with no key, or when nobody answered.
 */
export async function keyStateOf(field: string, settings: Partial<AppSettings>): Promise<'accepted' | 'refused' | 'unknown'> {
  const found = Object.entries(UPSTREAMS).find(([, u]) => u.second?.keyField === field);
  if (!found) return 'unknown';
  const [id, upstream] = found;
  const baseUrl = upstream.resolveBaseUrl(settings);
  const apiKey = upstream.resolveApiKey(settings);
  if (!upstream.second || !baseUrl || !apiKey) return 'unknown';
  if (!fitsHeader(apiKey)) return 'refused';
  try {
    const address = await addressFor(id, [baseUrl, upstream.second.baseUrl], apiKey);
    return 'refused' in address ? 'refused' : 'took' in address && address.took ? 'accepted' : 'unknown';
  } catch {
    return 'unknown';
  }
}

let bridgeServer: http.Server | null = null;

// ── Anthropic -> OpenAI (request) ───────────────────────────────────

interface OAMessage {
  role: string;
  content: unknown;
  tool_calls?: unknown[];
  tool_call_id?: string;
}

function flattenSystemText(system: unknown): string {
  if (!system) return '';
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .filter((b): b is { type: string; text: string } => !!b && typeof b === 'object' && (b as { type?: string }).type === 'text')
      .map((b) => b.text)
      .join('\n\n');
  }
  return '';
}

/**
 * The wire payloads are parsed JSON, so their properties are `unknown` until
 * something checks them. These readers are that check, in one place: they keep
 * the translation below readable without `any` standing in for "I have not
 * looked". A field that is missing or the wrong type reads as absent, which is
 * how a translator should treat it.
 */
type Json = Record<string, unknown>;

const asObj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {});
const asStr = (v: unknown): string => (typeof v === 'string' ? v : '');
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function blockToOpenAIContentPart(block: Json): Record<string, unknown> {
  if (block.type === 'text') return { type: 'text', text: asStr(block.text) };
  if (block.type === 'image') {
    const src = asObj(block.source);
    if (src.type === 'base64') {
      return { type: 'image_url', image_url: { url: `data:${asStr(src.media_type)};base64,${asStr(src.data)}` } };
    }
    if (src.type === 'url') {
      return { type: 'image_url', image_url: { url: asStr(src.url) } };
    }
  }
  // Fail loudly rather than silently drop: a block Tars doesn't understand
  // is a turn the agent will misinterpret if it goes through half-translated.
  throw new Error(`Unsupported Anthropic content block type: ${block.type}`);
}

function anthropicMessagesToOpenAI(messages: Json[]): OAMessage[] {
  const out: OAMessage[] = [];

  for (const msg of messages) {
    const role = asStr(msg.role);
    if (typeof msg.content === 'string') {
      out.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    const parts: Record<string, unknown>[] = [];
    const toolCalls: Record<string, unknown>[] = [];
    const toolResultMessages: OAMessage[] = [];

    for (const raw of msg.content) {
      const block = asObj(raw);
      switch (block.type) {
        case 'text':
        case 'image':
          parts.push(blockToOpenAIContentPart(block));
          break;
        case 'tool_use':
          toolCalls.push({
            id: asStr(block.id),
            type: 'function',
            function: { name: asStr(block.name), arguments: JSON.stringify(block.input ?? {}) },
          });
          break;
        case 'tool_result': {
          const content = typeof block.content === 'string'
            ? block.content
            : Array.isArray(block.content)
              ? block.content.map(asObj).filter(c => c.type === 'text').map(c => asStr(c.text)).join('\n')
              : JSON.stringify(block.content ?? '');
          toolResultMessages.push({ role: 'tool', tool_call_id: asStr(block.tool_use_id), content });
          break;
        }
        case 'thinking':
        case 'redacted_thinking':
          // No OpenAI wire equivalent; the turn loop does not need it echoed
          // back, so it is dropped rather than failed (see file header).
          break;
        default:
          throw new Error(`Unsupported Anthropic content block type: ${block.type}`);
      }
    }

    if (toolCalls.length > 0) {
      out.push({ role: 'assistant', content: parts.length ? parts : null, tool_calls: toolCalls });
    } else if (parts.length > 0) {
      // A lone text part collapses to a plain string: most Venice models were
      // tuned against plain-string content, only vision needs the array form.
      const content = parts.length === 1 && parts[0].type === 'text' ? (parts[0] as { text: string }).text : parts;
      out.push({ role, content });
    }

    out.push(...toolResultMessages);
  }

  return out;
}

function anthropicToolsToOpenAI(tools: Json[] | undefined): Record<string, unknown>[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.input_schema },
  }));
}

function anthropicToolChoiceToOpenAI(choice: Json | undefined): unknown {
  if (!choice) return undefined;
  switch (choice.type) {
    case 'auto': return 'auto';
    case 'any': return 'required';
    case 'none': return 'none';
    case 'tool': return { type: 'function', function: { name: choice.name } };
    default: return 'auto';
  }
}

export function anthropicRequestToOpenAI(body: Json): Record<string, unknown> {
  const messages: OAMessage[] = [];
  const systemText = flattenSystemText(body.system);
  if (systemText) messages.push({ role: 'system', content: systemText });
  messages.push(...anthropicMessagesToOpenAI(asArr(body.messages).map(asObj)));

  const stream = !!body.stream;
  return {
    model: body.model,
    messages,
    ...(body.tools ? { tools: anthropicToolsToOpenAI(asArr(body.tools).map(asObj)) } : {}),
    ...(body.tool_choice ? { tool_choice: anthropicToolChoiceToOpenAI(asObj(body.tool_choice)) } : {}),
    max_tokens: body.max_tokens,
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    stream,
    // Only meaningful with stream:true; asks Venice for a final usage-only
    // chunk so the translated message_delta can carry real output_tokens.
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
}

// ── OpenAI -> Anthropic (response, non-streaming) ───────────────────

const STOP_REASON_MAP: Record<string, string> = {
  stop: 'end_turn',
  tool_calls: 'tool_use',
  length: 'max_tokens',
  content_filter: 'end_turn',
};

/**
 * The Anthropic stop reason for an OpenAI finish reason, read from the map's
 * own keys. A plain lookup answers for the names every object has: a vendor
 * saying `constructor` got Object's own function back, which JSON drops, and
 * the reply reached the claude binary with no stop_reason at all.
 */
function stopReasonFor(finishReason: string): string {
  return Object.hasOwn(STOP_REASON_MAP, finishReason) ? STOP_REASON_MAP[finishReason] : 'end_turn';
}

const noAnswer = (name: string, words: string | null) => because(`${name} gave no model's answer`, words);

export function openAIResponseToAnthropic(json: Json, requestedModel: string): Record<string, unknown> {
  const choice = asObj(asArr(json.choices)[0]);
  const message = asObj(choice.message);
  const content: Record<string, unknown>[] = [];

  if (message.content) {
    content.push({ type: 'text', text: typeof message.content === 'string' ? message.content : String(message.content) });
  }
  for (const raw of asArr(message.tool_calls)) {
    const tc = asObj(raw);
    const fn = asObj(tc.function);
    let input: unknown = {};
    try { input = JSON.parse(asStr(fn.arguments) || '{}'); } catch { input = {}; }
    content.push({ type: 'tool_use', id: asStr(tc.id), name: asStr(fn.name), input });
  }

  return {
    id: asStr(json.id) || `msg_${crypto.randomBytes(12).toString('hex')}`,
    type: 'message',
    role: 'assistant',
    model: asStr(json.model) || requestedModel,
    content,
    stop_reason: stopReasonFor(asStr(choice.finish_reason)),
    stop_sequence: null,
    usage: {
      input_tokens: asNum(asObj(json.usage).prompt_tokens),
      output_tokens: asNum(asObj(json.usage).completion_tokens),
    },
  };
}

// ── OpenAI -> Anthropic (response, streaming) ───────────────────────

function sseWrite(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * The vendor's stream, as Claude Code reads one. False when no model answered in it, or an error ended it: the agent is
 * told, with the vendor's words, where an empty message would leave it silent.
 */
async function streamOpenAIAsAnthropic(upstream: Response, res: http.ServerResponse, requestedModel: string, name: string, apiKey: string | null): Promise<boolean> {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  });

  const messageId = `msg_${crypto.randomBytes(12).toString('hex')}`;
  sseWrite(res, 'message_start', {
    type: 'message_start',
    message: {
      id: messageId, type: 'message', role: 'assistant', model: requestedModel,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  let nextIndex = 0;
  let textIndex = -1;
  let textOpen = false;
  const toolBlocks = new Map<number, { index: number; id: string; name: string }>();
  let finishReason: string | null = null;
  let outputTokens = 0;
  /** What came that is no part of an answer: an error, a page. */
  let stray = '';
  const keepStray = (text: string) => { if (stray.length <= FAILURE_BYTES) stray += `${text}\n`; };
  let failed = false;

  // Response.body is a web ReadableStream; Readable.fromWeb gives it a typed,
  // guaranteed async iterator rather than relying on lib.dom for one.
  const nodeStream = upstream.body ? Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]) : [];
  const decoder = new TextDecoder();
  let buffer = '';

  reading: for await (const chunk of nodeStream) {
    buffer = (buffer + decoder.decode(chunk as Buffer, { stream: true })).replace(/\r\n/g, '\n');
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const rawEvent = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const line = rawEvent.split('\n').find((l) => l.startsWith('data:'));
      if (!line) { keepStray(rawEvent); continue; }
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;

      let parsed: Json;
      try { parsed = JSON.parse(data); } catch { keepStray(data); continue; }

      // Some services write it with no `error`: a message, and no choice. An empty one says nothing, and one after the
      // end the answer announced is no error of it.
      if (parsed.error || (!finishReason && asStr(parsed.message).trim() && !asArr(parsed.choices).length)) {
        stray = data;
        failed = true;
        break reading;
      }

      if (parsed.usage) {
        outputTokens = asNum(asObj(parsed.usage).completion_tokens) || outputTokens;
      }

      const choice = asObj(asArr(parsed.choices)[0]);
      if (!choice.delta && !choice.finish_reason) { keepStray(data); continue; }
      const delta = asObj(choice.delta);

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        if (!textOpen) {
          textIndex = nextIndex++;
          textOpen = true;
          sseWrite(res, 'content_block_start', { type: 'content_block_start', index: textIndex, content_block: { type: 'text', text: '' } });
        }
        sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: textIndex, delta: { type: 'text_delta', text: delta.content } });
      }

      for (const rawCall of asArr(delta.tool_calls)) {
        const tc = asObj(rawCall);
        const fn = asObj(tc.function);
        const slot = asNum(tc.index);
        let block = toolBlocks.get(slot);
        if (!block) {
          const index = nextIndex++;
          block = { index, id: asStr(tc.id) || `call_${slot}`, name: asStr(fn.name) };
          toolBlocks.set(slot, block);
          sseWrite(res, 'content_block_start', {
            type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
          });
        }
        if (fn.arguments) {
          sseWrite(res, 'content_block_delta', {
            type: 'content_block_delta', index: block.index, delta: { type: 'input_json_delta', partial_json: asStr(fn.arguments) },
          });
        }
      }

      if (choice.finish_reason) finishReason = asStr(choice.finish_reason);
    }
  }

  if (failed || (nextIndex === 0 && !finishReason)) {
    const said = failed ? stray : stray + buffer;
    const words = said.length > FAILURE_BYTES ? null : cleanWords(said, apiKey);
    sseWrite(res, 'error', { type: 'error', error: { type: 'api_error', message: noAnswer(name, words) } });
    res.end();
    return false;
  }

  if (textOpen) sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: textIndex });
  for (const block of toolBlocks.values()) {
    sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: block.index });
  }

  sseWrite(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReasonFor(finishReason || 'stop'), stop_sequence: null },
    usage: { output_tokens: outputTokens },
  });
  sseWrite(res, 'message_stop', { type: 'message_stop' });
  res.end();
  return true;
}

// ── /v1/messages/count_tokens ────────────────────────────────────────

/** Anthropic's own rule of thumb for English text; good enough to keep the
 *  CLI's preflight satisfied when there is no real endpoint to ask. */
function estimateTokens(body: Json): number {
  const parts: string[] = [];
  if (typeof body.system === 'string') parts.push(body.system);
  else if (Array.isArray(body.system)) parts.push(...body.system.map(b => asStr(asObj(b).text)));
  for (const rawMsg of asArr(body.messages)) {
    const msg = asObj(rawMsg);
    if (typeof msg.content === 'string') {
      parts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (b?.type === 'text') parts.push(b.text || '');
        if (b?.type === 'tool_result' && typeof b.content === 'string') parts.push(b.content);
      }
    }
  }
  const chars = parts.join('\n').length;
  return Math.max(1, Math.ceil(chars / 4));
}

// ── Request handling ─────────────────────────────────────────────────

function sendError(res: http.ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
}

async function handleMessages(
  anthropicBody: Json,
  res: http.ServerResponse,
  upstreamId: string,
  baseUrl: string,
  apiKey: string | null,
  signal: AbortSignal,
): Promise<void> {
  let openAIBody: Record<string, unknown>;
  try {
    openAIBody = anthropicRequestToOpenAI(anthropicBody);
  } catch (err) {
    sendError(res, 400, 'invalid_request_error', (err as Error).message);
    return;
  }

  if (apiKey && !fitsHeader(apiKey)) {
    sendError(res, 401, 'authentication_error', 'Key refused: the key set in Tars holds a line break or a character no key has. Paste it again in Settings, AI providers.');
    return;
  }

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  // Omitted, not sent empty: some self-hosted OpenAI-compatible servers
  // (vLLM, llama.cpp, LM Studio with auth off) reject an Authorization header
  // that carries nothing rather than treating it as absent.
  if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

  const { name, second } = UPSTREAMS[upstreamId];
  let base = baseUrl;
  if (second && apiKey) {
    const address = await addressFor(upstreamId, [baseUrl, second.baseUrl], apiKey, signal);
    if ('refused' in address) {
      sendError(res, 401, 'authentication_error', keyRefused(name));
      return;
    }
    if ('unsaid' in address) {
      sendError(res, 503, 'api_error', secondUnsaid(name));
      return;
    }
    base = address.baseUrl;
  }

  let upstream: Response;
  try {
    upstream = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(openAIBody),
      signal,
      // The conversation follows no redirect away from an address that is in this file; the user's own server may.
      ...(upstreamId === 'custom' ? {} : { redirect: 'manual' as const }),
    });
  } catch (err) {
    if (signal.aborted) throw err;
    const code = asStr(asObj((err as Error).cause).code);
    sendError(res, 502, 'api_error', `${name} could not be reached${code ? ` (${code})` : ''}.`);
    return;
  }

  if (!upstream.ok) {
    // Refused on its way, a conversation goes nowhere else: the next request asks again, first, which address takes the key.
    if (second && upstream.status === 401) taken.delete(upstreamId);
    const type = upstream.status === 401 ? 'authentication_error' : upstream.status === 403 ? 'permission_error' : 'api_error';
    sendError(res, upstream.status, type, await failureOf(upstreamId, upstream, apiKey));
    return;
  }

  const answered = openAIBody.stream
    ? await streamOpenAIAsAnthropic(upstream, res, asStr(anthropicBody.model), name, apiKey)
    : await answerWhole(upstream, res, asStr(anthropicBody.model), name, apiKey);
  if (answered && second && apiKey) keepAddress(upstreamId, apiKey, base);
}

/** The vendor's answer read whole, as Claude Code reads one. False when it is no model's, which the agent is told. */
async function answerWhole(upstream: Response, res: http.ServerResponse, requestedModel: string, name: string, apiKey: string | null): Promise<boolean> {
  const text = await upstream.text();
  let json: Json = {};
  try { json = asObj(JSON.parse(text)); } catch { /* no JSON: no model's answer */ }
  if (!asArr(json.choices).length) {
    sendError(res, 502, 'api_error', noAnswer(name, text.length > FAILURE_BYTES ? null : cleanWords(text, apiKey)));
    return false;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(openAIResponseToAnthropic(json, requestedModel)));
  return true;
}

function handleCountTokens(anthropicBody: Json, res: http.ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ input_tokens: estimateTokens(anthropicBody) }));
}

// ── Server lifecycle ─────────────────────────────────────────────────

export function startOpenAIBridgeServer(): void {
  if (bridgeServer) return;

  bridgeServer = http.createServer(async (req, res) => {
    if (!bridgeAuthorized(req.headers)) {
      sendError(res, 401, 'authentication_error', "Not the bridge's token, as a Bearer or as x-api-key");
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${OPENAI_BRIDGE_PORT}`);
    // First path segment is the upstream id (see UPSTREAMS above); everything
    // after it must match the Anthropic Messages routes the claude binary
    // itself appends to ANTHROPIC_BASE_URL.
    const segments = url.pathname.split('/').filter(Boolean);
    const upstreamId = segments[0];
    const rest = `/${segments.slice(1).join('/')}`;
    const upstream = upstreamId ? UPSTREAMS[upstreamId] : undefined;

    const isMessages = rest === '/v1/messages';
    const isCountTokens = rest === '/v1/messages/count_tokens';
    if (req.method !== 'POST' || !upstream || (!isMessages && !isCountTokens)) {
      sendError(res, 404, 'not_found_error', 'Not found');
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: Json = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    } catch {
      sendError(res, 400, 'invalid_request_error', 'Invalid JSON body');
      return;
    }

    if (isCountTokens) {
      handleCountTokens(body, res);
      return;
    }

    const settings = readAppSettingsFromDisk();
    const baseUrl = upstream.resolveBaseUrl(settings);
    if (!baseUrl) {
      sendError(res, 401, 'authentication_error', `No base URL configured for "${upstreamId}" in Tars settings`);
      return;
    }

    const controller = new AbortController();
    res.on('close', () => controller.abort());

    try {
      await handleMessages(body, res, upstreamId, baseUrl, upstream.resolveApiKey(settings), controller.signal);
    } catch (err) {
      console.error(`OpenAI bridge error (${upstreamId}):`, err);
      const message = `${upstream.name} stopped in the middle of its answer.`;
      if (!res.headersSent) {
        sendError(res, 502, 'api_error', message);
      } else {
        // Only a stream has sent its head by then.
        sseWrite(res, 'error', { type: 'error', error: { type: 'api_error', message } });
        res.end();
      }
    }
  });

  bridgeServer.listen(OPENAI_BRIDGE_PORT, '127.0.0.1', () => {
    console.log(`OpenAI-compatible bridge running on http://127.0.0.1:${OPENAI_BRIDGE_PORT}`);
  });

  bridgeServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`Port ${OPENAI_BRIDGE_PORT} is in use, OpenAI-compatible bridge not started`);
    } else {
      console.error('OpenAI-compatible bridge error:', err);
    }
  });
}

export function stopOpenAIBridgeServer(): void {
  if (bridgeServer) {
    const stopping = bridgeServer;
    bridgeServer = null;
    stopping.close();
    stopping.closeAllConnections();
  }
}
