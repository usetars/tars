import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { scrubValue, projectEnvValues, projectEnvValuesAsync, type ScrubContext } from '../../electron/services/trace-scrub';

/**
 * The masking of tars-scrub-3 (BAC-877, from the end-to-end privacy test of 16/12): what tars-scrub-2 let through.
 *
 * How it fails, written before the code (17/12):
 * 1. A secret under a telling name inside a JSON string, its quotes escaped (`{\"password\": \"...\"}`): a file a tool
 *    writes, code (`apiKey: \"...\"`), a tool's result wrapped in JSON; or the same nested twice (`\\\"`). It leaves.
 * 2. Tars's own keys (`tars_`, `tbr_`, `tbi_`), a GitLab, Linear, Telegram bot or Supabase key, by its shape: it leaves.
 *    (The Audit's M1 on #934, before its fix.) Or a Telegram bot's key in the Bot API's address, `bot<id>:<key>/`, where
 *    the digits follow a letter: it leaves.
 *    (The end-to-end privacy test of 17/12 on #934, N1, before its fix.) Or Tars's own keys and tokens in the shapes they
 *    are really made in: `tars_live_<ULID>_<43>` and `tars_test_`, the older `pc_live_` and `pc_test_`, and the `tbr_`,
 *    `tbi_` and `tbp_` tokens, 43 characters of base64url that may hold `-` or `_` early: they leave whole or in part.
 * 3. `--password <value>`, `--token <value>`, `--password=<value>` on a command line: the value leaves.
 * 4. The values of a .env file in a sub-folder of the project (`apps/api/.env`): they leave; or the scan reads
 *    node_modules or .git, or never ends on a large tree.
 * 5. An image, sent whole as base64 (a data URL, or a content block's base64 source): it leaves.
 * 6. Over-correction: a word that is no secret is masked: an identifier `tars_settings_file`, a flag `--token-file`
 *    with its path, the word password with no value, a JSON string with no secret, a plain key and value. *
 * Added before the fix of the Audit's reading of #1075 (2026-12-23):
 * 7. The same values, looked for without holding the main thread, are not the same: one is missing, or one of
 *    node_modules, a link, a template or a file too large is there; or a folder that is gone throws.
 */

const ctx = (over: Partial<ScrubContext> = {}): ScrubContext => ({ homeDirs: ['/home/zoe'], knownSecrets: [], envValues: [], ...over });
const scrub = (v: unknown, c: ScrubContext = ctx()) => JSON.stringify(scrubValue(v, c, {}));
const leaves = (v: unknown, secret: string, c?: ScrubContext) => scrub(v, c).includes(secret);
/** A tool call as the OpenAI wire carries it: its arguments a JSON string. */
const toolCall = (args: unknown) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify(args) } }] });

let tree: string | undefined;
afterEach(() => { if (tree) fs.rmSync(tree, { recursive: true, force: true }); tree = undefined; });

describe('tars-scrub-3', () => {
  it('1. a secret under a telling name inside a JSON string, escaped once or twice, is masked', () => {
    const pw = 'Hq7vRt2mWx9p';
    expect(leaves(toolCall({ path: 'config.json', content: `{\n  "db": { "password": "${pw}" }\n}\n` }), pw), 'a .json file a tool writes').toBe(false);
    expect(leaves(toolCall({ path: 'a.ts', content: `const c = { apiKey: "${pw}" };\n` }), pw), 'code a tool writes').toBe(false);
    expect(leaves({ role: 'tool', tool_call_id: 'w1', content: JSON.stringify({ output: `{ "password": "${pw}" }` }) }, pw), 'a result wrapped in JSON').toBe(false);
    // The text holds `\\\"token\\\": \\\"...\\\"`: JSON in a JSON string, itself in a JSON string.
    const twice = JSON.stringify({ output: JSON.stringify({ inner: JSON.stringify({ token: pw }) }) });
    expect(twice).toContain('\\\\\\"token\\\\\\"');
    expect(leaves({ role: 'tool', tool_call_id: 'w1', content: twice }, pw), 'nested twice').toBe(false);
    expect(leaves({ role: 'user', content: `aws_secret_access_key = ${pw}` }, pw), 'plain, as before').toBe(false);
  });

  it('2. Tars\'s own keys and GitLab, Linear, Telegram and Supabase keys are masked by their shape', () => {
    // Made up, and put together here so that no whole key is written in this file (a host's secret scanning reads it).
    const body = (n: number) => 'xK9mQ2vB7nR4tY8wZ1aC3dE6fG0hJ2kL5pS8uV1'.repeat(2).slice(0, n);
    const hex = (n: number) => '0123456789abcdef'.repeat(4).slice(0, n);
    const keys = [
      ['tars', body(28)], ['tbr', body(28)], ['tbi', body(28)],
      ['glpat', body(20)], ['lin_api', body(40)],
      ['7012345678', `AA${body(33)}`], ['sbp', hex(40)], ['sb_secret', body(24)],
    ].map(([prefix, rest]) => `${prefix}${prefix === 'glpat' ? '-' : prefix === '7012345678' ? ':' : '_'}${rest}`);
    for (const k of keys) expect(leaves({ role: 'user', content: `use ${k} for it` }, k), k).toBe(false);
    const bot = `7012345678:AA${body(33)}`;
    expect(leaves({ role: 'user', content: `curl https://api.telegram.org/bot${bot}/sendMessage -d text=hi` }, bot.split(':')[1]), 'in the Bot API\'s address').toBe(false);
  });

  it('2. Tars\'s own keys and tokens in the shapes they are really made in are masked whole', () => {
    // Put together here, as they are made, so that no whole key is written in this file.
    const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    const ulid = (seed: number) => Array.from({ length: 26 }, (_, i) => CROCKFORD[(seed * 7 + i * 13) % 32]).join('');
    const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const alnum = (seed: number, n: number) => Array.from({ length: n }, (_, i) => ALNUM[(seed * 11 + i * 17) % 62]).join('');
    const B64URL = `${ALNUM}-_`;
    // A token whose second character is `-` or `_`, as the random ones often are.
    const token = (seed: number, early: string) => `${B64URL[seed % 62]}${early}${Array.from({ length: 41 }, (_, i) => B64URL[(seed * 5 + i * 19) % 64]).join('')}`;
    const keys = [
      ['tars', 'live', `${ulid(1)}_${alnum(1, 43)}`], ['tars', 'test', `${ulid(2)}_${alnum(2, 43)}`],
      ['pc', 'live', `${ulid(3)}_${alnum(3, 43)}`], ['pc', 'test', `${ulid(4)}_${alnum(4, 43)}`],
      ['tbr', '', token(5, '-')], ['tbr', '', token(6, '_')], ['tbi', '', token(7, '-')], ['tbp', '', token(8, '_')],
    ].map(([prefix, kind, rest]) => [prefix, kind, rest].filter(Boolean).join('_'));
    for (const k of keys) {
      const out = scrub({ role: 'user', content: `export KEY=${k} && run` });
      expect(out.includes(k.slice(-20)), k).toBe(false);
      expect(out, k).toContain('<SECRET_');
    }
  });

  it('3. the value after --password or --token on a command line is masked', () => {
    for (const line of ['mysql --password Hq7vRt2mWx9p -u root', 'deploy --token=Hq7vRt2mWx9p', 'cli --password "Hq7vRt2mWx9p"']) {
      expect(leaves({ role: 'user', content: line }, 'Hq7vRt2mWx9p'), line).toBe(false);
    }
  });

  it('4. the values of a .env in a sub-folder are read, never node_modules or .git', () => {
    tree = fs.mkdtempSync(path.join(os.tmpdir(), 'scrub3-env-'));
    const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(tree!, rel)), { recursive: true }); fs.writeFileSync(path.join(tree!, rel), text); };
    put('.env', 'ROOT_KEY=Root9Value8x\n');
    put('apps/api/.env', 'API_KEY=Sub7Folder6Key\n');
    put('apps/web/.env.local', 'WEB_KEY=Web5Local4Key\n');
    put('node_modules/pkg/.env', 'NM_KEY=Node3Mod2Key1\n');
    put('.git/.env', 'GIT_KEY=Git1Dir0Key9z\n');
    const values = projectEnvValues(tree);
    expect(values).toEqual(expect.arrayContaining(['Root9Value8x', 'Sub7Folder6Key', 'Web5Local4Key']));
    expect(values).not.toContain('Node3Mod2Key1');
    expect(values).not.toContain('Git1Dir0Key9z');
  });

  it('7. the values read without holding the main thread are the same ones', async () => {
    tree = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-scrub-async-'));
    const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(tree!, file)), { recursive: true }); fs.writeFileSync(path.join(tree!, file), text); };
    put('.env', 'ROOT_KEY=Root9Value8x\n');
    put('apps/api/.env.local', 'SUB_KEY=Sub7Folder6Key\n');
    put('a/b/c/d/.env', 'DEEP_KEY=Deep4Folder4Key\n');
    put('a/b/c/d/e/.env', 'TOO_DEEP=Deep5Folder5Key\n');
    put('.env.example', 'EX_KEY=Example1Value2\n');
    put('node_modules/pkg/.env', 'NM_KEY=Node3Mod2Key1\n');
    put('big/.env', `BIG_KEY=Big1File2Key3\n${'#'.repeat(70 * 1024)}`);
    if (process.platform !== 'win32') {
      put('elsewhere/secret', 'LINK_KEY=Link1File2Key3\n');
      fs.symlinkSync(path.join(tree, 'elsewhere', 'secret'), path.join(tree, 'apps', '.env'));
    }
    const values = await projectEnvValuesAsync(tree);
    expect([...values].sort()).toEqual(['Deep4Folder4Key', 'Root9Value8x', 'Sub7Folder6Key']);
    expect([...values].sort()).toEqual([...projectEnvValues(tree)].sort());
    expect(await projectEnvValuesAsync(path.join(tree, 'gone'))).toEqual([]);
  });

  it('5. an image is left out, as a data URL or a base64 content block', () => {
    const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg';
    expect(leaves({ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }] }, b64), 'a data URL').toBe(false);
    expect(leaves({ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } }] }, b64), 'a base64 block').toBe(false);
  });

  it('6. what is no secret is left as it is', () => {
    const kept = [
      'see tars_settings_file in the code', 'run it with --token-file ./token.txt', 'the password field is required',
      JSON.stringify({ name: 'demo', version: '1.0.0' }), 'mode = production',
    ];
    for (const text of kept) expect(scrub({ role: 'user', content: text }), text).toBe(JSON.stringify({ role: 'user', content: text }));
  });
});
