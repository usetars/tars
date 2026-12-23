import * as fs from 'node:fs';
import * as path from 'node:path';
import { API_TOKEN_FILE, BRIDGE_TOKEN_FILE, PRIVATE_DIR } from '../constants';
import { readSecrets } from './settings-secrets';
import { projectEnvValuesAsync, type ScrubContext } from './trace-scrub';

/**
 * What the message search masks before it indexes a message: the secrets Tars
 * holds and the projects' .env values. Gathered at each sync that has something
 * to index, so a key added since the last one is masked too, and without
 * holding the main thread: a project can hold thousands of folders.
 */
export async function messageSearchSecrets(projectPaths: Iterable<string>): Promise<Partial<ScrubContext>> {
  const known: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      if (value.length >= 8) known.push(value);
    } else if (value && typeof value === 'object') {
      for (const inner of Object.values(value as Record<string, unknown>)) collect(inner);
    }
  };
  collect(readSecrets());
  for (const file of [API_TOKEN_FILE, BRIDGE_TOKEN_FILE, path.join(PRIVATE_DIR, 'traces-reader-token')]) {
    try {
      const value = fs.readFileSync(file, 'utf8').trim();
      if (value.length >= 8) known.push(value);
    } catch {
      // No such token on this install.
    }
  }
  const envValues = new Set<string>();
  for (const projectPath of new Set(projectPaths)) {
    for (const value of await projectEnvValuesAsync(projectPath)) envValues.add(value);
  }
  return { knownSecrets: [...new Set(known)], envValues: [...envValues] };
}
