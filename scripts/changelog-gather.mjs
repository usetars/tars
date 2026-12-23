#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { gatherChangelog } from './changelog-lines.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
if (args.length !== 2) {
  console.error('usage: npm run changelog:gather -- <version> <date>');
  process.exit(2);
}

try {
  const [version, date] = args;
  const result = gatherChangelog({ root: ROOT, version, date });
  console.log(`Wrote ${result.lines.length} line(s) for ${version} into src/data/changelog.ts and removed ${result.removed.length} file(s).`);
  if (result.remaining.length) {
    console.log(`Still pending: ${result.remaining.map(name => `changelog/next/${name}`).join(', ')}`);
  }
} catch (err) {
  console.error(`changelog:gather: ${err.message}`);
  process.exit(1);
}
