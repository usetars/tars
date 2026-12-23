// Tars's plugin for Kilo CLI (2.1.2). Kilo loads it from KILO_CONFIG_CONTENT's `plugin`, which Tars sets for each of
// its agents (electron/providers/kilo-provider.ts), and starts every function this module exports: only one is.
// The logic is in tars-kilo-core.mjs, where it is tested.

import { createTarsKilo, tarsSender } from './tars-kilo-core.mjs';
import { kiloCliPid } from '../tars-hook-lib.mjs';

export const TarsKilo = async ({ client }) => {
  const pid = kiloCliPid(process.pid);
  return createTarsKilo({ client, env: process.env, send: tarsSender(process.env, pid), pid });
};
