// A run on a real account, without one: the real runner, the run's own setup, and a test that leaves what ESSAI_CAS says.
import { defineConfig } from '@playwright/test';
import { relireEnSortant } from '../../../../e2e/qa-matrice/rien-de-garde.mjs';

process.env.E2E_REEL ||= '1';
relireEnSortant();

export default defineConfig({
  testDir: '.',
  workers: 1,
  outputDir: process.env.ESSAI_SORTIE,
  preserveOutput: 'always',
  reporter: [['list']],
  globalSetup: ['../../../../e2e/qa-matrice/rien-de-garde-run.ts'],
});
