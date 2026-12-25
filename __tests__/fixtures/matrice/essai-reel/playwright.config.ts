// A run with a real program, without one: the real runner, the run's own setup, and a test that leaves what ESSAI_CAS says.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  workers: 1,
  outputDir: process.env.ESSAI_SORTIE,
  preserveOutput: 'always',
  reporter: [['list']],
  globalSetup: ['../../../../e2e/qa-matrice/rien-de-garde-run.ts'],
});
