/**
 * The tests on a real account that an ordinary run leaves aside (playwright.config.ts), one line each, so that its report and its
 * total count them as skipped: whoever reads only those does not take them for played. Which they are:
 * e2e/qa-matrice/essais-reels.mjs. Nothing runs here.
 */
import { test } from '@playwright/test';
import * as path from 'path';
import { essaisDe, laissesDeCote } from './qa-matrice/essais-reels.mjs';

for (const name of laissesDeCote([], essaisDe(path.resolve('e2e')))) {
  test.skip(`${name}: on a real account, so not played here, only by its own name`, async () => {});
}
