import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { CLIPaths } from '../types';
import { dataPath } from '../constants';
import { getPath, joinPathEntries, pathEntries } from '../platform';
import { windowsCliDirs } from '../providers/cli-exec';
import { cliPathDirs } from '../utils/cli-path-dirs';
import { writeAtomicSync } from '../utils/secret-file';

/**
 * The PATH file MCP servers read (~/.tars/cli-paths.json).
 *
 * Every change to cliPaths, from the window or the API, goes through
 * saveCLIPathsConfig so the file always matches the settings the terminals
 * already follow (BAC-930).
 */
export const CLI_PATHS_CONFIG_FILE = dataPath('cli-paths.json');

/**
 * The folders cli-paths.json's fullPath starts with, after the user's own:
 * where CLIs are installed on this platform. On darwin/linux the list it has
 * always been.
 */
export function defaultCliDirs(homeDir: string): string[] {
  if (process.platform === 'win32') return windowsCliDirs(process.env);
  const defaultPaths = [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(homeDir, '.local/bin'),
    path.join(homeDir, 'Library/pnpm'),
    path.join(homeDir, '.yarn/bin'),
  ];

  // Add nvm paths
  const nvmDir = path.join(homeDir, '.nvm/versions/node');
  if (fs.existsSync(nvmDir)) {
    try {
      const versions = fs.readdirSync(nvmDir);
      for (const version of versions) {
        defaultPaths.push(path.join(nvmDir, version, 'bin'));
      }
    } catch {
      // Ignore
    }
  }
  return defaultPaths;
}

/**
 * The process PATH as entries: `;`-separated on Windows, whose every drive
 * holds a colon, under whatever spelling the variable has there. darwin/linux:
 * split on `:` exactly as before, an unset PATH giving one empty entry.
 */
export function processPathEntries(): string[] {
  if (process.platform === 'win32') return pathEntries(getPath(process.env, 'win32'), 'win32');
  return (process.env.PATH || '').split(':');
}

/**
 * A settings value as cli-paths.json stores it: a missing or malformed
 * additionalPaths becomes an empty list rather than crashing the save.
 */
function normalizeCLIPaths(paths: Partial<CLIPaths> | undefined | null): CLIPaths {
  const source = paths && typeof paths === 'object' ? paths : {};
  const additionalPaths = Array.isArray(source.additionalPaths)
    ? source.additionalPaths.filter((entry): entry is string => typeof entry === 'string' && !!entry)
    : [];
  return { ...source, additionalPaths } as CLIPaths;
}

/** The full PATH string for cliPaths: configured dirs first, then defaults and the process PATH. */
export function buildCLIPathsFullPath(paths: Partial<CLIPaths> | undefined | null): string {
  const normalized = normalizeCLIPaths(paths);
  const allPaths = [...new Set([
    ...cliPathDirs(normalized),
    ...defaultCliDirs(os.homedir()),
    ...processPathEntries(),
  ])];
  return joinPathEntries(allPaths, process.platform);
}

/**
 * Save CLI paths to the shared config file that MCP can read.
 */
export function saveCLIPathsConfig(paths: Partial<CLIPaths> | undefined | null): void {
  const normalized = normalizeCLIPaths(paths);
  const config = {
    ...normalized,
    fullPath: buildCLIPathsFullPath(normalized),
    updatedAt: new Date().toISOString(),
  };
  writeAtomicSync(CLI_PATHS_CONFIG_FILE, JSON.stringify(config, null, 2));
}

/**
 * Load CLI paths config from file
 */
function loadCLIPathsConfig(): (CLIPaths & { fullPath: string }) | null {
  try {
    if (fs.existsSync(CLI_PATHS_CONFIG_FILE)) {
      const content = fs.readFileSync(CLI_PATHS_CONFIG_FILE, 'utf-8');
      return JSON.parse(content);
    }
  } catch {
    // Ignore
  }
  return null;
}

/**
 * Get CLI paths config for use by other parts of the app
 */
export function getCLIPathsConfig(): CLIPaths & { fullPath: string } {
  const config = loadCLIPathsConfig();
  if (config) {
    return config;
  }

  return {
    amp: '',
    antigravity: '',
    claude: '',
    codex: '',
    gemini: '',
    grok: '',
    qwencode: '',
    opencode: '',
    pi: '',
    gws: '',
    gcloud: '',
    gh: '',
    node: '',
    minimax: '',
    additionalPaths: [],
    fullPath: buildCLIPathsFullPath(null),
  };
}

/**
 * Get the full PATH string including configured and default paths
 */
export function getFullPath(): string {
  const config = getCLIPathsConfig();
  return config.fullPath;
}
