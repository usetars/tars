import * as fs from 'fs';
import * as path from 'path';
import { APP_SETTINGS_FILE, privatePath } from '../constants';
import type { AppSettings } from '../types';
import { ensureDataDir } from '../utils';
import { describeSecretFileError } from '../utils/secret-file';
import { approvalsAsHeld } from './endpoint-approvals';
import { sentryTokenOutOf, settingsToSave } from './sentry-token';
import { migrateSecrets, readSecrets, saveSettingsSplit } from './settings-secrets';
import { retireTelegramBot, withoutRetiredSettings } from './telegram-retired';

/**
 * The app's settings, and their only owner (3.0.0): what is in memory, and what goes to app-settings.json and to the
 * private folder. The engine and the window both read them here and change them here, so that neither holds a copy
 * the other does not see.
 *
 * A change is a whole new object made from getAppSettings() in the same turn: one made before an await would put back
 * what another side changed meanwhile.
 */

let current: AppSettings | undefined;

/** Whether the file was there and could not be read at the start: the first write keeps it aside before it goes over it. */
let unread = false;

const followers = new Set<() => void>();

/** The settings as they are now. Read at each use, never kept. */
export function getAppSettings(): AppSettings {
  if (!current) throw new Error('The settings are read before they are loaded');
  return current;
}

/** The settings from now on, in memory only; whoever follows them is told. */
export function setAppSettings(settings: AppSettings): void {
  current = settings;
  for (const follower of [...followers]) {
    try {
      follower();
    } catch (err) {
      console.error('[settings] a change was not followed:', err);
    }
  }
}

/** Runs `fn` after each change of the settings in memory. */
export function onAppSettingsChange(fn: () => void): void {
  followers.add(fn);
}

function defaultSettings(): AppSettings {
  return {
    notificationsEnabled: true,
    notifyOnWaiting: true,
    notifyOnComplete: true,
    notifyOnStop: true,
    notifyOnError: true,
    hermesRelayEnabled: false,
    slackEnabled: false,
    slackBotToken: '',
    slackAppToken: '',
    slackSigningSecret: '',
    slackChannelId: '',
    slackAllowedUserIds: [],
    discordEnabled: false,
    discordBotToken: '',
    discordChannelId: '',
    discordAllowedUserIds: [],
    discordRequireMention: true,
    errorReportsEnabled: false,
    sentryAuthToken: '',
    sentryTriageProject: '',
    jiraEnabled: false,
    jiraDomain: '',
    jiraEmail: '',
    jiraApiToken: '',
    socialDataEnabled: false,
    socialDataApiKey: '',
    xPostingEnabled: false,
    xApiKey: '',
    xApiSecret: '',
    xAccessToken: '',
    xAccessTokenSecret: '',
    tasmaniaEnabled: false,
    tasmaniaServerPath: '',
    gwsEnabled: false,
    gwsSkillsInstalled: false,
    verboseModeEnabled: false,
    // statusLineEnabled is deliberately absent. It used to default to false,
    // two lines above a check reading `!== false` and a comment saying it
    // defaults to true for new users, so for everyone who had never touched
    // the switch the app took the disable branch on every launch and deleted
    // `statusLine` out of ~/.claude/settings.json. Absent means unchosen, and
    // unchosen means Tars leaves that file alone.
    chromeEnabled: false,
    autoCheckUpdates: true,
    autoStartAgentsOnLaunch: true,
    chatsReadEachOther: false,
    opencodeEnabled: false,
    opencodeDefaultModel: '',
    ampEnabled: false,
    ampDefaultModel: '',
    cliPaths: {
      amp: '',
      antigravity: '',
      claude: '',
      codex: '',
      gemini: '',
      grok: '',
      qwencode: '',
      opencode: '',
      kilo: '',
      pi: '',
      gws: '',
      gcloud: '',
      gh: '',
      node: '',
      minimax: '',
      additionalPaths: [],
    },
  };
}

/** The settings read from the disk, at the start, and held from then on. */
export function loadAppSettings(): void {
  current = readFromDisk();
}

function readFromDisk(): AppSettings {
  const defaults = defaultSettings();
  unread = false;
  // Every key out of ~/.tars before anything reads one (services/settings-secrets.ts),
  // then what a 2.0.4 left of Tars's own Telegram bot (services/telegram-retired.ts).
  migrateSecrets();
  retireTelegramBot();
  try {
    if (fs.existsSync(APP_SETTINGS_FILE)) {
      unread = true;
      const saved = JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf-8'));
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('it holds no settings');
      // The Sentry token is kept in ~/.tars-private (services/sentry-token.ts),
      // and so are the other secrets (settings-secrets.json).
      // chatsReadEachOther is on only for the boolean true: the file is in
      // ~/.tars, which every agent can write, and "false" or 1 would read as
      // on to a page that tests it for truth (the Audit's L1 on #360). A
      // newInterface the file still holds is read by nothing since 3.0.0, and
      // the first save drops it (RETIRED_SETTINGS, services/telegram-retired.ts).
      // So is the owner's approval of each endpoint (services/endpoint-approvals.ts): the file alone approves none.
      const read = approvalsAsHeld({ ...defaults, ...sentryTokenOutOf(saved), ...readSecrets(), chatsReadEachOther: saved.chatsReadEachOther === true }, { atBoot: true });
      unread = false;
      return read;
    }
  } catch (err) {
    console.error(`Failed to load app settings: ${describeSecretFileError(err)}`);
  }
  return { ...defaults, ...sentryTokenOutOf({}), ...readSecrets() };
}

/**
 * The file the start could not read, kept before the defaults Tars runs on are written over it. In the private folder:
 * the next start erases every copy of the settings left in ~/.tars (settings-secrets.ts), and an old file may hold
 * keys, which no agent is to read. Throws when it cannot be kept, and the save is then refused.
 */
function keepUnreadFile(): void {
  if (!unread) return;
  if (fs.existsSync(APP_SETTINGS_FILE)) {
    const aside = privatePath(`${path.basename(APP_SETTINGS_FILE)}.unreadable-${Date.now()}`);
    fs.mkdirSync(path.dirname(aside), { recursive: true, mode: 0o700 });
    try {
      // Copied, so that a save that fails after this leaves the file where it was.
      fs.copyFileSync(APP_SETTINGS_FILE, aside, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(aside, 0o600);
    } catch {
      // One that may not be read may still be moved.
      fs.renameSync(APP_SETTINGS_FILE, aside);
    }
    console.error(`[settings] ${path.basename(APP_SETTINGS_FILE)} could not be read at the start, and was kept as ${path.basename(aside)} in the private folder`);
  }
  unread = false;
}

/**
 * The settings written, or a throw saying why. For a caller that must not hold in memory what is not on disk (the
 * traces' and endpoints' settings, traces-handlers.ts: a consent to upload set in memory and never written was
 * answered ok, the Audit's L2 on #599).
 */
export function writeAppSettings(settings: AppSettings): void {
  ensureDataDir();
  keepUnreadFile();
  // 0600 and atomic. The secrets go to ~/.tars-private (settings-secrets.json,
  // and the Sentry token's own file), the rest to app-settings.json.
  saveSettingsSplit(withoutRetiredSettings(settingsToSave(settings)) as AppSettings);
}

/** The settings written; a failure is said in the log alone. */
export function saveAppSettings(settings: AppSettings): void {
  try {
    writeAppSettings(settings);
  } catch (err) {
    console.error('Failed to save app settings:', err);
  }
}
