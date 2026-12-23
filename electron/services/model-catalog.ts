import * as fs from 'fs';
import * as path from 'path';
import { DATA_DIR } from '../constants';

/**
 * Live model + price catalogue.
 *
 * Model lists and per-token prices used to be hardcoded, so a new model or a
 * price change needed a release. models.dev publishes both for 193 providers,
 * in USD per million tokens, and re-syncs hourly; it is MIT licensed and
 * supports conditional GET, so the usual refresh costs one 304 and no body.
 *
 * Three tiers, in order: fresh fetch, last-good copy on disk (served whatever
 * its age), then the compiled-in floor. A network failure must never zero out
 * cost accounting.
 */

const CATALOG_URL = 'https://models.dev/api.json';
const MIRROR_URL = 'https://raw.githubusercontent.com/anomalyco/models.dev/dev/models.json';
const CACHE_FILE = path.join(DATA_DIR, 'model-catalog.json');
const META_FILE = path.join(DATA_DIR, 'model-catalog.meta.json');
const TTL_MS = 6 * 60 * 60 * 1000;

export interface ModelCost {
  /** USD per million tokens */
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
}

export interface CatalogModel {
  id: string;
  name: string;
  cost?: ModelCost;
  limit?: { context?: number; output?: number };
  reasoning?: boolean;
  reasoning_options?: Array<{ type: string; values: string[] }>;
  tool_call?: boolean;
  release_date?: string;
  family?: string;
}

interface CatalogProvider {
  id?: string;
  name?: string;
  models: Record<string, CatalogModel>;
}

type Catalog = Record<string, CatalogProvider>;

/**
 * Tars provider id to models.dev key. A provider absent from this map simply
 * has no catalogue entry; its picker falls back to the static registry.
 */
const PROVIDER_KEYS: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  gemini: 'google',
  grok: 'xai',
  openrouter: 'openrouter',
  deepseek: 'deepseek',
  moonshot: 'moonshotai',
  qwen: 'alibaba',
  zhipu: 'zai',
  minimax: 'minimax',
  mimo: 'xiaomi',
  nvidia: 'nvidia',
  opencode: 'opencode',
  qwencode: 'alibaba',
  venice: 'venice',
  'ollama-cloud': 'ollama-cloud',
  // No 'ollama' entry: models.dev catalogues hosted vendors, and local
  // Ollama's catalogue is whatever the user has pulled onto their own
  // machine - the built-in list in ollama-provider.ts is the floor,
  // permanently, not just until this syncs. Ollama Cloud above is the
  // separate hosted product (ollama-cloud-provider.ts) and does have a
  // catalogue entry here.
  //
  // No 'custom-openai' entry either, and there never will be one: a private
  // or self-hosted endpoint is by definition not in a public catalogue. Its
  // one model comes from what the user typed in Settings - see
  // custom-openai-provider.ts's getModels() and the models:list IPC handler.
  //
  // No 'amp' entry, and it is not an oversight: Amp publishes no model
  // selection and picks its own mix per request, so there is nothing to price
  // per model. `amp usage` is where its spend lives, on Amp's side.
};

/**
 * Who else is asked for a model its agent's own provider does not list: the companies that make models before the
 * services that resell them, so an exact id is priced by its maker when the maker lists it.
 */
const SEARCH_ORDER = [
  'anthropic', 'openai', 'google', 'xai', 'deepseek', 'moonshotai', 'zai', 'minimax', 'xiaomi', 'alibaba',
  'openrouter', 'nvidia', 'opencode', 'venice', 'ollama-cloud',
];

/** The providers that run a model on a server of the user's own (`local` is Tasmania): no public price is theirs. */
const OWN_SERVERS = new Set(['ollama', 'local', 'custom-openai']);

/**
 * Claude's models at their own prices, for when the catalogue cannot be read or no longer lists one: exact ids, never
 * a family, whose models do not share a price (Haiku 5.5 is a tenth of Haiku 4.5). From models.dev on 2026-12-21; the
 * last five, which it has dropped, are Anthropic's list prices the bots' own table held until 2.1.2.
 */
const cost = (input: number, output: number, cache_read: number, cache_write: number): ModelCost => ({ input, output, cache_read, cache_write });
const FLOOR = new Map<string, ModelCost>([
  ['claude-fable-5-2', cost(8, 40, 0.2, 10)],
  ['claude-fable-5-1', cost(10, 50, 0.25, 12.5)],
  ['claude-fable-5', cost(10, 50, 1, 12.5)],
  ['claude-opus-5-6', cost(4, 20, 0.2, 5)],
  ['claude-opus-5-5', cost(4, 20, 0.2, 5)],
  ['claude-opus-5', cost(5, 25, 0.5, 6.25)],
  ['claude-opus-4-8', cost(5, 25, 0.5, 6.25)],
  ['claude-opus-4-7', cost(5, 25, 0.5, 6.25)],
  ['claude-opus-4-6', cost(5, 25, 0.5, 6.25)],
  ['claude-opus-4-5', cost(5, 25, 0.5, 6.25)],
  ['claude-sonnet-5-6', cost(2, 10, 0.1, 2.5)],
  ['claude-sonnet-5-5', cost(2, 10, 0.1, 2.5)],
  ['claude-sonnet-5', cost(2, 10, 0.2, 2.5)],
  ['claude-sonnet-4-6', cost(3, 15, 0.3, 3.75)],
  ['claude-sonnet-4-5', cost(3, 15, 0.3, 3.75)],
  ['claude-haiku-5-5', cost(0.1, 0.5, 0.01, 0.125)],
  ['claude-haiku-4-5', cost(1, 5, 0.1, 1.25)],
  ['claude-opus-4-1', cost(15, 75, 1.5, 18.75)],
  ['claude-opus-4', cost(15, 75, 1.5, 18.75)],
  ['claude-sonnet-4', cost(3, 15, 0.3, 3.75)],
  ['claude-3-7-sonnet', cost(3, 15, 0.3, 3.75)],
  ['claude-3-5-haiku', cost(0.8, 4, 0.08, 1)],
]);

let memo: Catalog | null = null;
let memoAt = 0;
let inFlight: Promise<Catalog | null> | null = null;

function readMeta(): { etag?: string; fetchedAt?: number } {
  try {
    return JSON.parse(fs.readFileSync(META_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function readCache(): Catalog | null {
  try {
    return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8')) as Catalog;
  } catch {
    return null;
  }
}

function writeCache(catalog: Catalog, etag: string | null): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(catalog));
    fs.writeFileSync(META_FILE, JSON.stringify({ etag: etag ?? undefined, fetchedAt: Date.now() }));
  } catch {
    // A cache we cannot write is a slower app, not a broken one.
  }
}

async function fetchCatalog(url: string, etag?: string): Promise<{ catalog: Catalog | null; etag: string | null; notModified: boolean }> {
  const headers: Record<string, string> = { 'User-Agent': 'Tars' };
  if (etag) headers['If-None-Match'] = etag;

  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  if (res.status === 304) return { catalog: null, etag: etag ?? null, notModified: true };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const catalog = (await res.json()) as Catalog;
  if (!catalog || typeof catalog !== 'object' || !catalog.anthropic) {
    throw new Error('catalogue shape not recognised');
  }
  return { catalog, etag: res.headers.get('etag'), notModified: false };
}

/** Refreshes at most once per TTL. Never throws. */
export async function loadCatalog(force = false): Promise<Catalog | null> {
  if (!force && memo && Date.now() - memoAt < TTL_MS) return memo;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const meta = readMeta();
    const cached = readCache();
    const fresh = !force && meta.fetchedAt && Date.now() - meta.fetchedAt < TTL_MS;

    if (cached && fresh) {
      memo = cached;
      memoAt = Date.now();
      return cached;
    }

    for (const url of [CATALOG_URL, MIRROR_URL]) {
      try {
        const { catalog, etag, notModified } = await fetchCatalog(url, cached ? meta.etag : undefined);
        if (notModified && cached) {
          writeCache(cached, meta.etag ?? null);
          memo = cached;
          memoAt = Date.now();
          return cached;
        }
        if (catalog) {
          writeCache(catalog, etag);
          memo = catalog;
          memoAt = Date.now();
          return catalog;
        }
      } catch {
        // try the mirror, then fall through to the cache
      }
    }

    // Stale beats nothing: an old catalogue still prices yesterday's models.
    if (cached) {
      memo = cached;
      memoAt = Date.now();
      return cached;
    }
    return null;
  })();

  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

/** Synchronous view for hot paths; whatever was last loaded or cached. */
export function catalogSync(): Catalog | null {
  if (memo) return memo;
  const cached = readCache();
  if (cached) {
    memo = cached;
    memoAt = 0; // unknown age, a refresh is still due
  }
  return memo;
}

export interface ResolvedModel {
  id: string;
  name: string;
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
  effortValues?: string[];
  cost?: ModelCost;
  releaseDate?: string;
}

/**
 * models.dev suffixes an undated id with "(latest)": `claude-sonnet-4-5` is
 * named "Claude Sonnet 4.5 (latest)" because it is the alias that tracks the
 * newest build of that family. It does NOT mean the newest model there is.
 *
 * Tars printed it verbatim in the model picker, so the list read as if Sonnet
 * 4.5 were current while Opus 5 sat two rows above it. The suffix comes off,
 * and the row says what it actually is instead.
 */
function isAliasName(name: string): boolean {
  return /\(latest\)\s*$/i.test(name);
}

function displayName(name: string): string {
  return name.replace(/\s*\(latest\)\s*$/i, '').trim() || name;
}

/** Every model the catalogue knows for a Tars provider, newest first. */
export function modelsForProvider(providerId: string): ResolvedModel[] {
  const key = PROVIDER_KEYS[providerId];
  const catalog = catalogSync();
  if (!key || !catalog?.[key]?.models) return [];

  return Object.values(catalog[key].models)
    .map(m => ({
      id: m.id,
      name: displayName(m.name || m.id),
      alias: isAliasName(m.name || ''),
      contextWindow: m.limit?.context,
      maxOutput: m.limit?.output,
      reasoning: m.reasoning,
      effortValues: m.reasoning_options?.find(o => o.type === 'effort')?.values,
      cost: m.cost,
      releaseDate: m.release_date,
    }))
    .sort((a, b) => (b.releaseDate || '').localeCompare(a.releaseDate || ''));
}

/** Each section's priced models by lower-cased id, made once per catalogue. */
let priced: { catalog: Catalog; sections: Map<string, Map<string, ModelCost>> } | null = null;

function pricedModels(catalog: Catalog, key: string): Map<string, ModelCost> {
  if (priced?.catalog !== catalog) priced = { catalog, sections: new Map() };
  let section = priced.sections.get(key);
  if (!section) {
    section = new Map();
    for (const [id, model] of Object.entries(catalog[key]?.models ?? {})) {
      if (model.cost && !section.has(id.toLowerCase())) section.set(id.toLowerCase(), model.cost);
    }
    priced.sections.set(key, section);
  }
  return section;
}

/**
 * What may follow a model's id and still name that model: a full date (`-20251001`, `-2025-12-11`, Vertex's
 * `@20251001`), Bedrock's version (`-v1:0`) and Claude Code's long context mark (`[1m]`). Not a month and a day
 * (`-0731`): vendors price those builds apart.
 */
const VERSION_SUFFIX = /(?:\[1m\]|-v\d+:\d+|[-@]20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|-20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))$/;
/** Claude's ids as OpenRouter and Bedrock write them: `anthropic/claude-...`, `us.anthropic.claude-...`. */
const CLAUDE_VENDOR = /^(?:anthropic\/|(?:[a-z-]+\.)?anthropic\.)(?=claude-)/;

/** The names an id is looked up by, itself first, then without what does not change the model. */
function namesOf(modelId: string): string[] {
  const names = [modelId.toLowerCase()];
  const add = (name: string) => { if (name && !names.includes(name)) names.push(name); };
  let name = names[0];
  for (let next = name.replace(VERSION_SUFFIX, ''); next !== name; next = name.replace(VERSION_SUFFIX, '')) {
    name = next;
    add(name);
  }
  for (const known of [...names]) add(known.replace(CLAUDE_VENDOR, ''));
  return names;
}

/** The price a Tars provider's own entry lists under this very id, or null: no other provider, no other name. */
export function listedPrice(modelId: string, providerId: string): ModelCost | null {
  const catalog = catalogSync();
  const key = PROVIDER_KEYS[providerId];
  return (catalog && key && pricedModels(catalog, key).get(modelId.toLowerCase())) || null;
}

/**
 * The price of exactly this model, or null: a neighbour's is never taken (BAC-1059). The id is looked up as it is, at
 * the agent's own provider then at the others, then the same without its date or version (transcripts carry
 * claude-haiku-4-5-20251001, which the catalogue may list undated), then among Claude's models Tars knows itself.
 * A model on a server of the user's own has no public price, and a provider's free offer is no price elsewhere.
 */
export function priceFor(modelId: string, providerId?: string): ModelCost | null {
  if (providerId && OWN_SERVERS.has(providerId)) return null;
  const catalog = catalogSync();
  const own = providerId ? PROVIDER_KEYS[providerId] : undefined;
  const names = namesOf(modelId);
  for (const name of catalog ? names : []) {
    const hit = own ? pricedModels(catalog!, own).get(name) : undefined;
    if (hit) return hit;
    for (const key of SEARCH_ORDER) {
      const elsewhere = key === own ? undefined : pricedModels(catalog!, key).get(name);
      if (elsewhere && (elsewhere.input || elsewhere.output)) return elsewhere;
    }
  }
  for (const name of names) {
    const known = FLOOR.get(name);
    if (known) return known;
  }
  return null;
}

/** Price within one provider's catalogue entry only: no other provider's rate, no compiled floor. */
export function priceForProvider(modelId: string, providerId: string): ModelCost | null {
  const key = PROVIDER_KEYS[providerId];
  if (!key) return null;
  return searchModels(catalogSync()?.[key]?.models, modelId, modelId.toLowerCase());
}

function searchModels(models: CatalogProvider['models'] | undefined, modelId: string, id: string): ModelCost | null {
  if (!models) return null;
  if (models[modelId]?.cost) return models[modelId].cost!;

  let best: { len: number; cost: ModelCost } | null = null;
  for (const [candidate, model] of Object.entries(models)) {
    if (!model.cost) continue;
    const c = candidate.toLowerCase();
    if (id.startsWith(c) || c.startsWith(id)) {
      const len = Math.min(c.length, id.length);
      if (!best || len > best.len) best = { len, cost: model.cost };
    }
  }
  return best?.cost ?? null;
}

/** For the UI: is this figure priced from the live catalogue or a fallback? */
export function catalogStatus(): { loaded: boolean; fetchedAt: number | null; providers: number; models: number } {
  const catalog = catalogSync();
  const meta = readMeta();
  let models = 0;
  if (catalog) {
    for (const p of Object.values(catalog)) models += Object.keys(p.models || {}).length;
  }
  return {
    loaded: !!catalog,
    fetchedAt: meta.fetchedAt ?? null,
    providers: catalog ? Object.keys(catalog).length : 0,
    models,
  };
}

/** Test seam. */
export function resetCatalogCache(): void {
  memo = null;
  memoAt = 0;
  inFlight = null;
}
