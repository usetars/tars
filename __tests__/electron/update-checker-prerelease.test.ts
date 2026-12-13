import { describe, it, expect, vi, beforeEach } from 'vitest';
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
 * The same on the three systems: only the name of the feed file differs (latest-mac.yml, latest.yml,
 * latest-linux.yml), and the setting is the app's, not the system's.
 *
 * The provider is electron-updater's own, with the updater as update-checker.ts leaves it: electron-updater's state
 * for that version, then the module's settings at its load. Only the network is a stand-in: GitHub's feed, its
 * /releases/latest (v2.0.8, the app's last release) and the files of v2.0.8.
 */

/** The updater electron-updater builds for an app of this version: what its constructor sets (AppUpdater.js). */
const { updater } = vi.hoisted(() => ({ updater: {} as Record<string, unknown> }));
vi.mock('electron-updater', () => ({ autoUpdater: updater }));
vi.mock('electron', () => ({ BrowserWindow: vi.fn(), app: { getVersion: () => String(updater.version) } }));
vi.mock('../../electron/constants', () => ({ GITHUB_REPO: 'usetars/tars' }));

const RELEASES = '/usetars/tars/releases';
/** Newest first, as GitHub's feed lists them: the engine's two prereleases, an app prerelease, the app's release. */
const FEED_TAGS = ['engine-latest', 'engine-v3.0.0', 'v3.0.1-beta.1', 'v2.0.8'];
const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
${FEED_TAGS.map((tag) => `  <entry>
    <id>tag:github.com,2008:Repository/1/${tag}</id>
    <link rel="alternate" type="text/html" href="https://github.com${RELEASES}/tag/${tag}"/>
    <title>${tag}</title>
    <content type="html">notes of ${tag}</content>
  </entry>`).join('\n')}
</feed>`;
const YML = [
  'version: 2.0.8',
  'files:',
  '  - url: Tars-2.0.8.zip',
  '    sha512: c2hhNTEy',
  '    size: 1',
  'path: Tars-2.0.8.zip',
  'sha512: c2hhNTEy',
  "releaseDate: '2026-12-10T00:00:00.000Z'",
  '',
].join('\n');

/** GitHub as the provider asks it. Anything else, a feed file of another tag among them, is not there. */
const asked: string[] = [];
const executor = {
  request: async (options: { path?: string }) => {
    const at = String(options.path);
    asked.push(at);
    if (at === `${RELEASES}.atom`) return FEED;
    if (at === `${RELEASES}/latest`) return JSON.stringify({ tag_name: 'v2.0.8' });
    if (new RegExp(`^${RELEASES}/download/v2\\.0\\.8/latest[-a-z0-9]*\\.yml$`).test(at)) return YML;
    throw new HttpError(404);
  },
};

/** The app at `version`, update-checker.ts loaded over it, and electron-updater's provider asked what to update to. */
async function latestFor(version: string, platform: 'darwin' | 'win32' | 'linux'): Promise<string | null> {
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
  try {
    return (await provider.getLatestVersion()).tag ?? null;
  } catch (err) {
    return `refused: ${(err as Error).message.split('\n')[0]}`;
  }
}

beforeEach(() => { asked.length = 0; });

describe('the app updates from its latest release, never from a prerelease (1, 2)', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    it(`${platform}: an app at x.y.z-0 does not take the first entry of the feed, engine-latest (1a)`, async () => {
      expect(await latestFor('3.0.1-0', platform)).toBe('v2.0.8');
      expect(asked.some((p) => p.includes('/download/engine-')), 'a file of the engine\'s release was asked for').toBe(false);
    });

    it(`${platform}: a beta app does not take a prerelease (1b)`, async () => {
      expect(await latestFor('3.0.0-beta.1', platform)).toBe('v2.0.8');
      expect(asked.some((p) => p.includes('/download/v3.0.1-beta.1/')), 'the prerelease\'s files were asked for').toBe(false);
    });

    it(`${platform}: a stable app reads /releases/latest, as before (3)`, async () => {
      expect(await latestFor('2.0.7', platform)).toBe('v2.0.8');
    });
  }
});
