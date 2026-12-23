'use client';

import { useEffect, useState } from 'react';
import { CLIS } from '@/lib/clis';
import { versionNumber } from '@/lib/cli-version';
import { useCliDetection } from './useCliDetection';
import { useShownClis } from './useShownClis';

/** Each program as the detection found it: its path, the version that binary gave, or still checking. */
export type CliVersions = Record<string, { path: string | null; version: string | null; loading: boolean }>;

/**
 * The command-line agents Tars can start, where the one detection found each, and the version that very binary answers:
 * the list of Settings, Agents, and of the setup assistant. One Tars cannot start yet is in neither.
 */
export function useCliVersions() {
  const { clis } = useShownClis();
  const { paths: detected, detecting, detectAgain } = useCliDetection();
  const [versions, setVersions] = useState<CliVersions>(() =>
    Object.fromEntries(CLIS.filter((c) => !c.soon).map((c) => [c.id, { path: null, version: null, loading: true }])),
  );

  useEffect(() => {
    if (!detected) return;
    let current = true;
    void Promise.all(
      CLIS.filter((c) => !c.soon).map(async (cli) => {
        const path = (cli.pathKey && detected[cli.pathKey]) || null;
        if (!path) return [cli.id, { path: null, version: null, loading: false }] as const;
        try {
          const result = await window.electronAPI?.shell?.version(path);
          return [cli.id, { path, version: result?.success ? versionNumber(result.output) : null, loading: false }] as const;
        } catch {
          return [cli.id, { path, version: null, loading: false }] as const;
        }
      }),
    ).then((entries) => { if (current) setVersions(Object.fromEntries(entries)); });
    return () => { current = false; };
  }, [detected]);

  return { clis: clis.filter((c) => !c.soon), versions, detecting, detectAgain };
}
