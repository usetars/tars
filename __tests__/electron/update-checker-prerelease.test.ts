import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as semver from 'semver';
import { HttpError } from 'builder-util-runtime';
import { GitHubProvider } from 'electron-updater/out/providers/GitHubProvider';

/**
 * The app updates from its own releases, never from a prerelease (the Audit's note on the engine's release layout,
 * reports/server/CT-REVIEW-TARS.md). From 3.0.0 the engine publishes prereleases in the same repository, usetars/tars:
 * `engine-latest` (the file tars-release.bundle, replaced at each engine version) and `engine-v<version>`.
 *
 * How it fails, written before the code:
 * 1. electron-updater turns allowPrerelease on by itself for an app whose own version is a prerelease
 *    (AppUpdater.js: `this.allowPrerelease = hasPrereleaseComponents(currentVersion)`), and the app never said
 *    otherwise. Its GitHub provider then reads the releases' Atom feed instead of /releases/latest:
 *    a. a version whose prerelease part is 0 (`npm version prerelease` gives x.y.z-0) has no channel, and the provider
 *       takes the first entry of the feed, whatever it is: engine-latest, as soon as the engine has published;
 *    b. a beta or alpha version takes the first prerelease tag of its channel or above: an app prerelease is an
 *       update, though Tars publishes none (scripts/release.mjs creates v<x.y.z> only, as the latest release).
 * 2. The engine's tags are read as versions: with the setting they are never read, whatever their name.
 * 3. A stable version changes: it reads /releases/latest before and after (the control).
 * 4. The notes the window shows are another release's. electron-updater takes them from releases.atom (the entry of
 *    the tag, else the feed's first), which keeps about the 10 newest releases of the repository: past ten engine
 *    releases after the app's last one, the window showed an engine release's notes over the app's update (Tars-Backend's
 *    note, stream C). Never a wrong file: the version and the files come from the tag. The notes are the release
 *    v<version>'s own, read from it, as the fallback reads them; nothing when GitHub does not answer.
 * The same on the three systems: only the name of the feed file differs (latest-mac.yml, latest.yml,
 * latest-linux.yml), and the setting is the app's, not the system's.
 *
 * The provider is electron-updater's own, with the updater as update-checker.ts leaves it: electron-updater's state
 * for that version, then the module's settings at its load. Only the network is a stand-in: GitHub's feed, its
 * /releases/latest (v2.1.0, the app's last release) and the files of v2.1.0.
 */

/** The updater electron-updater builds for an app of this version: what its constructor sets (AppUpdater.js). */
const { updater } = vi.hoisted(() => ({ updater: {} as Record<string, unknown> }));
vi.mock('electron-updater', () => ({ autoUpdater: updater }));
vi.mock('electron', () => ({ BrowserWindow: vi.fn(), app: { getVersion: () => String(updater.version) } }));
vi.mock('../../electron/constants', () => ({ GITHUB_REPO: 'usetars/tars' }));

const RELEASES = '/usetars/tars/releases';
/** Newest first, as GitHub's feed lists them: the engine's two prereleases, an app prerelease, the app's release. */
const FEED_TAGS = ['engine-latest', 'engine-v3.0.0', 'v3.0.1-beta.1', 'v2.1.0'];
const YML = [
  'version: 2.1.0',
  'files:',
  '  - url: Tars-2.1.0.zip',
  '    sha512: c2hhNTEy',
  '    size: 1',
  'path: Tars-2.1.0.zip',
  'sha512: c2hhNTEy',
  "releaseDate: '2026-12-10T00:00:00.000Z'",
  '',
].join('\n');

/** The feed as GitHub serves it, newest first, `tags` only. */
const feedOf = (tags: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
${tags.map((tag) => `  <entry>
    <id>tag:github.com,2008:Repository/1/${tag}</id>
    <link rel="alternate" type="text/html" href="https://github.com${RELEASES}/tag/${tag}"/>
    <title>${tag}</title>
    <content type="html">notes of ${tag}</content>
  </entry>`).join('\n')}
</feed>`;
const FEED = feedOf(FEED_TAGS);
let feedNow = FEED;

/** GitHub as the provider asks it. Anything else, a feed file of another tag among them, is not there. */
const asked: string[] = [];
const executor = {
  request: async (options: { path?: string }) => {
    const at = String(options.path);
    asked.push(at);
    if (at === `${RELEASES}.atom`) return feedNow;
    if (at === `${RELEASES}/latest`) return JSON.stringify({ tag_name: 'v2.1.0' });
    if (new RegExp(`^${RELEASES}/download/v2\\.1\\.0/latest[-a-z0-9]*\\.yml$`).test(at)) return YML;
    throw new HttpError(404);
  },
};

/** The app at `version`, update-checker.ts loaded over it, and electron-updater's provider asked what to update to. */
async function latestFor(version: string, platform: 'darwin' | 'win32' | 'linux', feed = FEED): Promise<string | null> {
  return (await updateFor(version, platform, feed))?.tag ?? null;
}

/** What electron-updater's provider finds for the app at `version`, or why it refused. */
async function updateFor(version: string, platform: 'darwin' | 'win32' | 'linux', feed = FEED): Promise<(Record<string, unknown> & { tag?: string }) | string> {
  for (const key of Object.keys(updater)) delete updater[key];
  const prerelease = semver.prerelease(version);
  Object.assign(updater, {
    version,
    currentVersion: semver.parse(version),
    allowPrerelease: prerelease != null && prerelease.length > 0,
    channel: null,
    fullChangelog: false,
    on: vi.fn(),
  });
  vi.resetModules();
  await import('../../electron/services/update-checker');
  const provider = new GitHubProvider({ provider: 'github', owner: 'usetars', repo: 'tars' }, updater as never, {
    executor: executor as never, isUseMultipleRangeRequest: false, platform,
  } as never);
  feedNow = feed;
  try {
    return await provider.getLatestVersion() as never;
  } catch (err) {
    return `refused: ${(err as Error).message.split('\n')[0]}`;
  }
}

beforeEach(() => { asked.length = 0; });

describe('the app updates from its latest release, never from a prerelease (1, 2)', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    it(`${platform}: an app at x.y.z-0 does not take the first entry of the feed, engine-latest (1a)`, async () => {
      expect(await latestFor('3.0.1-0', platform)).toBe('v2.1.0');
      expect(asked.some((p) => p.includes('/download/engine-')), 'a file of the engine\'s release was asked for').toBe(false);
    });

    it(`${platform}: a beta app does not take a prerelease (1b)`, async () => {
      expect(await latestFor('3.0.0-beta.1', platform)).toBe('v2.1.0');
      expect(asked.some((p) => p.includes('/download/v3.0.1-beta.1/')), 'the prerelease\'s files were asked for').toBe(false);
    });

    it(`${platform}: a stable app reads /releases/latest, as before (3)`, async () => {
      expect(await latestFor('2.0.7', platform)).toBe('v2.1.0');
    });
  }
});

describe('the notes the window shows are the app release\'s own (4)', () => {
  /** Eleven engine releases since the app's last one: v2.1.0 is out of the feed GitHub serves. */
  const CROWDED = feedOf(['engine-latest', ...Array.from({ length: 10 }, (_, i) => `engine-v3.0.${10 - i}`)]);
  const api: string[] = [];
  // The one file of the stand-in release is a Mac's: an update without a file for the system is not offered at all
  // (update-checker-no-file.test.ts), and these cases are about the notes.
  const system = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => { Object.defineProperty(process, 'platform', system); });
  beforeEach(() => {
    api.length = 0;
    Object.defineProperty(process, 'platform', { ...system, value: 'darwin' });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      api.push(String(url));
      if (String(url) === 'https://api.github.com/repos/usetars/tars/releases/tags/v2.1.0') {
        return { ok: true, json: async () => ({ tag_name: 'v2.1.0', body: 'notes of v2.1.0' }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    }));
  });

  /** The app's handler of electron-updater's update-available, given what the provider found, and what it sent. */
  async function shown(info: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    const send = vi.fn();
    const { initAutoUpdater } = await import('../../electron/services/update-checker');
    initAutoUpdater(() => ({ webContents: { send } }) as never);
    const on = updater.on as ReturnType<typeof vi.fn>;
    const handler = on.mock.calls.filter(([name]) => name === 'update-available').pop()?.[1] as (i: unknown) => unknown;
    await handler(info);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    return send.mock.calls.find(([channel]) => channel === 'app:update-available')?.[1];
  }

  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    it(`${platform}: with the feed full of engine releases, the update is v2.1.0 and its notes are v2.1.0's`, async () => {
      const found = await updateFor('2.0.7', platform, CROWDED);
      expect(typeof found === 'object' && found.version, 'the files are the tag\'s, as before').toBe('2.1.0');
      const sent = await shown(found as Record<string, unknown>);
      expect(sent?.latestVersion).toBe('2.1.0');
      expect(sent?.releaseNotes, 'an engine release\'s notes over the app\'s update').toBe('notes of v2.1.0');
    });
  }

  it('GitHub does not answer: no notes, rather than another release\'s', async () => {
    const found = await updateFor('2.0.7', 'darwin', CROWDED);
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const sent = await shown(found as Record<string, unknown>);
    expect(sent?.latestVersion).toBe('2.1.0');
    expect(sent?.releaseNotes).toBe('');
  });
});
