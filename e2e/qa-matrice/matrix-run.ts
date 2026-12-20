/**
 * Le deroulement du banc live de la matrice 2.1.1 pour une CLI : bac, application, deux agents,
 * une delegation, les quatre cellules de la ligne 1, puis les artefacts du run.
 */
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from '../fixture.mjs';
import { DEV_URL, apiPort } from '../ports.mjs';
import {
  buildReport, plain, planCli, redactSecrets, renderMarkdown, renderSummary, restoreCodexAuth, seedSandbox,
  type AgentSpec, type CliEntry, type CliReport, type Matrice, type Seeded, type Update,
} from './matrix-live';

type Electron = typeof import('@playwright/test')._electron;

export type MatrixEnv = {
  live: boolean;
  cli: string;
  newInterface: boolean;
  delegateS: number;
  timeoutMin: number;
  apiPort: string;
  claudeToken: string;
};

const whole = (name: string, fallback: number): number => {
  const raw = (process.env[name] ?? '').trim();
  return /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : fallback;
};

export function matrixEnv(): MatrixEnv {
  const newInterface = process.env.TARS_CLI_MATRIX_SHELL !== 'classic';
  const explicitPort = (process.env.TARS_CLI_MATRIX_API_PORT ?? process.env.MEL_PORT ?? '').trim();
  return {
    live: process.env.TARS_CLI_MATRIX_LIVE === '1',
    cli: (process.env.TARS_CLI_MATRIX_CLI ?? '').trim(),
    newInterface,
    delegateS: whole('TARS_CLI_MATRIX_DELEGATE_S', 240),
    timeoutMin: whole('TARS_CLI_MATRIX_TIMEOUT_MIN', 60),
    apiPort: explicitPort || apiPort(newInterface ? 31426 : 31425),
    claudeToken: (process.env.TARS_CLI_MATRIX_CLAUDE_TOKEN ?? '').trim(),
  };
}

export function selectedClis(matrice: Matrice, filter: string): CliEntry[] {
  const name = filter.trim();
  if (!name) return matrice.clis;
  const found = matrice.clis.filter((c) => c.cli === name);
  if (!found.length) {
    const known = matrice.clis.map((c) => c.cli).join(', ');
    throw new Error(`TARS_CLI_MATRIX_CLI=${name} n est pas dans e2e/qa-matrice/matrice.json (connus : ${known})`);
  }
  return found;
}

/** Le texte d un ecran sans aucun espace : une ligne repliee par le terminal reste reconnue. */
export function squash(text: string): string {
  return plain(text).replace(/\s+/g, '');
}

/** Retire de l ecran du chef l echo de sa consigne : R et D n y comptent pas comme reponses. */
export function stripEcho(screen: string, prompt: string, R: string, D: string): string {
  let out = squash(screen);
  const echo = squash(prompt);
  if (echo) out = out.split(echo).join('');
  return out.split(squash(`the message ${R}`)).join('').split(squash(`the single word ${D}`)).join('');
}
