import * as fs from 'fs';
import { isUnsafePathSegment } from '../../platform/windows-names';

/**
 * The dictation models Tars offers, compiled in (3.0.0, FRO-851). Every address Tars may fetch a model from, and every
 * size and sha256 a file is held to, is here and nowhere else: nothing is read from the web, a settings file or the
 * models folder to decide either.
 *
 * Each file is at an address that names an unchanging revision (a Hugging Face commit), or is a GitHub release file,
 * which its owner could replace: the sha256 then refuses it. On 2026-12-07 each file was compared, size and sha256, with
 * the bytes its address served, and the facts were read at their sources: Parakeet's languages and licence on its model
 * card, Whisper's languages in openai/whisper's tokenizer.py at 86098128c0b4 (base knows the first 99; the codes are
 * Whisper's own, Javanese is `jw`), Whisper's and Silero's licences in their repositories.
 */

export type DictationEngine = 'nemo-transducer' | 'whisper';
export type FileRole = 'encoder' | 'decoder' | 'joiner' | 'tokens' | 'vad';

export interface CatalogFile {
  /** Its name on the disk, in the model's folder. */
  readonly name: string;
  readonly role: FileRole;
  readonly url: string;
  readonly size: number;
  /** 64 lowercase hex characters. */
  readonly sha256: string;
}

export interface CatalogEntry {
  /** Its folder's name. */
  readonly id: string;
  readonly name: string;
  /** `vad`: the voice detector, which is no model to choose. `e2e-echo`: a test's own. */
  readonly engine: DictationEngine | 'vad' | 'e2e-echo';
  /** `<repository>@<commit>`, or the release. */
  readonly revision: string;
  /** The engine's own language codes. None for the voice detector. */
  readonly languages: readonly string[];
  readonly license: string;
  /** Who made it, as its licence asks. */
  readonly attribution: string;
  /** The voice detector it is used with, by id. */
  readonly vad?: string;
  readonly files: readonly CatalogFile[];
  /** The sum of its files' sizes, checked. */
  readonly totalBytes: number;
}

const hf = (repo: string, commit: string, file: string) => `https://huggingface.co/${repo}/resolve/${commit}/${file}`;

const PARAKEET_REPO = 'csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8';
const PARAKEET_COMMIT = 'ed5d745623472f97cfc2e6c2916ee248798fc5a8';
const TURBO_REPO = 'csukuangfj/sherpa-onnx-whisper-turbo';
const TURBO_COMMIT = '2ca6ff69fc878651b770880507669577ac41c2ff';
const BASE_REPO = 'csukuangfj/sherpa-onnx-whisper-base';
const BASE_COMMIT = 'bb53ee204431c90d314c1cc08d28d23e5b7927cc';

/** Parakeet TDT 0.6B v3: the 25 languages of its model card. */
const PARAKEET_LANGUAGES = [
  'bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it',
  'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk',
] as const;

/** Whisper's `LANGUAGES`, in its order. Large-v3 and turbo know all 100; earlier models, base among them, the first 99. */
const WHISPER_LANGUAGES = [
  'en', 'zh', 'de', 'es', 'ru', 'ko', 'fr', 'ja', 'pt', 'tr', 'pl', 'ca', 'nl', 'ar', 'sv', 'it', 'id', 'hi', 'fi',
  'vi', 'he', 'uk', 'el', 'ms', 'cs', 'ro', 'da', 'hu', 'ta', 'no', 'th', 'ur', 'hr', 'bg', 'lt', 'la', 'mi', 'ml',
  'cy', 'sk', 'te', 'fa', 'lv', 'bn', 'sr', 'az', 'sl', 'kn', 'et', 'mk', 'br', 'eu', 'is', 'hy', 'ne', 'mn', 'bs',
  'kk', 'sq', 'sw', 'gl', 'mr', 'pa', 'si', 'km', 'sn', 'yo', 'so', 'af', 'oc', 'ka', 'be', 'tg', 'sd', 'gu', 'am',
  'yi', 'lo', 'uz', 'fo', 'ht', 'ps', 'tk', 'nn', 'mt', 'sa', 'lb', 'my', 'bo', 'tl', 'mg', 'as', 'tt', 'haw', 'ln',
  'ha', 'ba', 'jw', 'su', 'yue',
] as const;

/** The same tokens file serves turbo and base. */
const WHISPER_TOKENS_SHA256 = 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126';
const WHISPER_TOKENS_SIZE = 816_730;

export const SILERO_VAD: CatalogEntry = {
  id: 'silero-vad',
  name: 'Silero VAD',
  engine: 'vad',
  revision: 'k2-fsa/sherpa-onnx release asr-models',
  languages: [],
  license: 'MIT',
  attribution: 'Silero VAD by Silero Team (snakers4/silero-vad), MIT, as published by the sherpa-onnx project.',
  files: [
    {
      name: 'silero_vad.onnx',
      role: 'vad',
      url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
      size: 643_854,
      sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
    },
  ],
  totalBytes: 643_854,
};

export const MODELS: readonly CatalogEntry[] = [
  {
    id: 'parakeet-tdt-0.6b-v3-int8',
    name: 'Parakeet TDT 0.6B v3',
    engine: 'nemo-transducer',
    revision: `${PARAKEET_REPO}@${PARAKEET_COMMIT}`,
    languages: PARAKEET_LANGUAGES,
    license: 'CC-BY-4.0',
    attribution: 'NVIDIA Parakeet TDT 0.6B v3 (nvidia/parakeet-tdt-0.6b-v3), CC BY 4.0, converted to ONNX int8 by the sherpa-onnx project (k2-fsa).',
    vad: 'silero-vad',
    files: [
      {
        name: 'encoder.int8.onnx',
        role: 'encoder',
        url: hf(PARAKEET_REPO, PARAKEET_COMMIT, 'encoder.int8.onnx'),
        size: 652_282_294,
        sha256: '1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479',
      },
      {
        name: 'decoder.int8.onnx',
        role: 'decoder',
        url: hf(PARAKEET_REPO, PARAKEET_COMMIT, 'decoder.int8.onnx'),
        size: 11_845_274,
        sha256: '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5',
      },
      {
        name: 'joiner.int8.onnx',
        role: 'joiner',
        url: hf(PARAKEET_REPO, PARAKEET_COMMIT, 'joiner.int8.onnx'),
        size: 6_355_277,
        sha256: 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98',
      },
      {
        name: 'tokens.txt',
        role: 'tokens',
        url: hf(PARAKEET_REPO, PARAKEET_COMMIT, 'tokens.txt'),
        size: 93_939,
        sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d',
      },
    ],
    totalBytes: 670_576_784,
  },
  {
    id: 'whisper-large-v3-turbo-int8',
    name: 'Whisper large-v3-turbo',
    engine: 'whisper',
    revision: `${TURBO_REPO}@${TURBO_COMMIT}`,
    languages: WHISPER_LANGUAGES,
    license: 'MIT',
    attribution: 'OpenAI Whisper large-v3-turbo (openai/whisper), MIT, converted to ONNX int8 by the sherpa-onnx project (k2-fsa).',
    vad: 'silero-vad',
    files: [
      {
        name: 'turbo-encoder.int8.onnx',
        role: 'encoder',
        url: hf(TURBO_REPO, TURBO_COMMIT, 'turbo-encoder.int8.onnx'),
        size: 674_716_297,
        sha256: 'b02dcdf54f348741e93fe732b67d933c8dcb6735655f710640143081db38878b',
      },
      {
        name: 'turbo-decoder.int8.onnx',
        role: 'decoder',
        url: hf(TURBO_REPO, TURBO_COMMIT, 'turbo-decoder.int8.onnx'),
        size: 361_080_764,
        sha256: '20accd02388482eb3a46bd615631adfdc85e1eb2c7db9ea3f02a40ffe6b81547',
      },
      {
        name: 'turbo-tokens.txt',
        role: 'tokens',
        url: hf(TURBO_REPO, TURBO_COMMIT, 'turbo-tokens.txt'),
        size: WHISPER_TOKENS_SIZE,
        sha256: WHISPER_TOKENS_SHA256,
      },
    ],
    totalBytes: 1_036_613_791,
  },
  {
    id: 'whisper-base-int8',
    name: 'Whisper base',
    engine: 'whisper',
    revision: `${BASE_REPO}@${BASE_COMMIT}`,
    languages: WHISPER_LANGUAGES.slice(0, 99),
    license: 'MIT',
    attribution: 'OpenAI Whisper base (openai/whisper), MIT, converted to ONNX int8 by the sherpa-onnx project (k2-fsa).',
    vad: 'silero-vad',
    files: [
      {
        name: 'base-encoder.int8.onnx',
        role: 'encoder',
        url: hf(BASE_REPO, BASE_COMMIT, 'base-encoder.int8.onnx'),
        size: 29_120_534,
        sha256: '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11',
      },
      {
        name: 'base-decoder.int8.onnx',
        role: 'decoder',
        url: hf(BASE_REPO, BASE_COMMIT, 'base-decoder.int8.onnx'),
        size: 130_672_026,
        sha256: '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d',
      },
      {
        name: 'base-tokens.txt',
        role: 'tokens',
        url: hf(BASE_REPO, BASE_COMMIT, 'base-tokens.txt'),
        size: WHISPER_TOKENS_SIZE,
        sha256: WHISPER_TOKENS_SHA256,
      },
    ],
    totalBytes: 160_609_290,
  },
];

/** Every entry Tars offers, the voice detector first. */
export const CATALOG: readonly CatalogEntry[] = [SILERO_VAD, ...MODELS];

const ROLES: Readonly<Record<CatalogEntry['engine'], readonly FileRole[]>> = {
  'nemo-transducer': ['encoder', 'decoder', 'joiner', 'tokens'],
  whisper: ['encoder', 'decoder', 'tokens'],
  vad: ['vad'],
  'e2e-echo': ['encoder', 'decoder', 'tokens'],
};

/** What the store writes beside a model's files, and its suffixes for what is not whole yet. */
export const MANIFEST = 'manifest.json';
export const PART = '.part';
export const PARTIAL = '.partial';

/** A name kept as it is on the three systems, which names nothing but itself. */
const plainName = (name: unknown, shape: RegExp): name is string => typeof name === 'string' && shape.test(name) && !isUnsafePathSegment(name, 'win32');

const PINNED: Readonly<Record<string, RegExp>> = {
  'huggingface.co': /^\/[\w.-]+\/[\w.-]+\/resolve\/[0-9a-f]{40}\/[\w.-]+$/,
  'github.com': /^\/k2-fsa\/sherpa-onnx\/releases\/download\/[\w.-]+\/[\w.-]+$/,
};

/** Whether a file may be fetched there: Tars's own at a pinned revision, a test's on this computer alone. */
function allowedAddress(url: unknown, ofATest: boolean): boolean {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const at = new URL(url);
  // Another spelling of an address is not the one that was checked.
  if (at.href !== url || at.username || at.password || at.search || at.hash) return false;
  if (ofATest) return at.protocol === 'http:' && at.hostname === '127.0.0.1' && at.port !== '';
  return at.protocol === 'https:' && at.port === '' && (PINNED[at.hostname]?.test(at.pathname) ?? false);
}

function entryProblem(entry: CatalogEntry, detectors: ReadonlySet<string>, ofATest: boolean): string | null {
  const roles = entry.engine === 'e2e-echo' && !ofATest ? undefined : ROLES[entry.engine];
  if (!plainName(entry.id, /^[a-z0-9][a-z0-9.-]*$/) || entry.id.endsWith(PARTIAL)) return 'its id is no folder name';
  if (!roles) return 'its engine is not known';
  if (!Array.isArray(entry.files) || entry.files.map(f => f.role).sort().join() !== [...roles].sort().join()) return 'the roles of its files do not fit its engine';
  const names = new Set<string>();
  for (const file of entry.files) {
    if (!plainName(file.name, /^[A-Za-z0-9][\w.-]*$/) || file.name.endsWith(PART) || file.name.toLowerCase() === MANIFEST) return 'a file name is not a plain one';
    // One name whatever its case, on macOS and Windows.
    if (names.has(file.name.toLowerCase())) return `${file.name} is there twice`;
    names.add(file.name.toLowerCase());
    if (!allowedAddress(file.url, ofATest)) return `the address of ${file.name} is not allowed`;
    if (!/^[0-9a-f]{64}$/.test(file.sha256)) return `the sha256 of ${file.name} is not one`;
    if (!Number.isSafeInteger(file.size) || file.size <= 0) return `the size of ${file.name} is not one`;
  }
  if (entry.totalBytes !== entry.files.reduce((n, f) => n + f.size, 0)) return 'its total is not the sum of its files';
  if (entry.engine === 'vad') return null;
  if (!entry.vad || !detectors.has(entry.vad)) return 'it names no voice detector of the catalog';
  if (!Array.isArray(entry.languages) || entry.languages.length === 0 || !entry.languages.every(l => /^[a-z]{2,3}$/.test(l))) return 'a language code is missing or malformed';
  return null;
}

/** Why a catalog is refused, or null. */
export function catalogProblem(entries: readonly CatalogEntry[], ofATest = false): string | null {
  const ids = new Set<string>();
  const detectors = new Set(entries.filter(e => e.engine === 'vad').map(e => e.id));
  for (const entry of entries) {
    const problem = ids.has(entry.id) ? 'it is there twice' : entryProblem(entry, detectors, ofATest);
    if (problem) return `${entry.id}: ${problem}`;
    ids.add(entry.id);
  }
  return null;
}

/**
 * The catalog, checked. A test adds its own models (DOROTHY_DICTATION_CATALOG, a JSON file), under DOROTHY_E2E and never
 * in a packaged build: beside Tars's own, which it cannot change, and served by this computer alone. Throws on a bad one.
 */
export function readCatalog(env: NodeJS.ProcessEnv, isPackaged: boolean): readonly CatalogEntry[] {
  const file = env.DOROTHY_E2E === '1' && !isPackaged ? env.DOROTHY_DICTATION_CATALOG : undefined;
  const added = file ? JSON.parse(fs.readFileSync(file, 'utf8')) as CatalogEntry[] : [];
  if (!Array.isArray(added)) throw new Error('The dictation catalog is refused: it is not a list');
  const own = added.find(e => CATALOG.some(c => c.id === e.id));
  const problem = catalogProblem(CATALOG) ?? catalogProblem(added, true) ?? (own ? `${own.id}: it is there twice` : null);
  if (problem) throw new Error(`The dictation catalog is refused: ${problem}`);
  return [...CATALOG, ...added];
}
