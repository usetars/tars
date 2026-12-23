#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { checkPendingChangelog } from './changelog-lines.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

try {
  const result = checkPendingChangelog(ROOT);
  console.log(`Checked ${result.files.length} pending changelog file(s), ${result.lines.length} line(s). Clean.`);
} catch (err) {
  console.error(`check:changelog: ${err.message}`);
  process.exit(1);
}
