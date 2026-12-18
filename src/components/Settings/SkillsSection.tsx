'use client';

import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { BrandSpinner, Button } from '@/components/ui';
import { useElectronSkills } from '@/hooks/useElectron';
import { usePluginsDatabase } from '@/lib/plugins-database';
import { getProviderDef } from '@/lib/providers';
import { ExtensionsBlock, ExtensionsRow } from './ExtensionsBlock';
import type { Skill } from './types';

interface SkillsSectionProps {
  skills: Skill[];
}

/** Sources shown before the « and N more » row. */
const SOURCES_SHOWN = 6;

/** The program's own name where the registry's label is the company's (the Settings lexicon of 18/12). */
const AGENT_NAMES: Record<string, string> = { claude: 'Claude Code' };

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Settings > Extensions > Skills & plugins (frames 6.02 and 6.10 of design/settings-1812/c6-extensions.pen).
 *
 * A summary, not an inventory: how many skills, which coding agents have them, and the sources they come from. The
 * app's Extensions page lists, searches and installs them; the page header's « Browse and install » goes there.
 * Values only: no sentence explains the page.
 */
export const SkillsSection = ({ skills }: SkillsSectionProps) => {
  const { refresh, installedSkillsByProvider, isElectron: hasElectron } = useElectronSkills();
  const { marketplaces, loading: sourcesLoading, error: sourcesError, refresh: refreshSources } = usePluginsDatabase();
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [sourcesTriedAt, setSourcesTriedAt] = useState<string | null>(null);

  const personal = skills.filter(s => s.source === 'user').length;
  const fromPlugins = skills.filter(s => s.source === 'plugin').length;
  const fromProjects = skills.filter(s => s.source === 'project').length;

  const handleCheck = async () => {
    setChecking(true);
    try {
      await refresh();
      setCheckedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
    } finally {
      setChecking(false);
    }
  };

  const handleRetrySources = async () => {
    await refreshSources();
    setSourcesTriedAt(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  };

  // The coding agents only (a program of their own: requiresCli), never the API providers, which run Claude Code's
  // program and so read its folders, nor Ollama, a model server. One without a skill is left out, but Claude Code,
  // whose folders every other one links from (skill:link-to-provider): the block never lists twenty rows of « none ».
  const agents = Object.entries(installedSkillsByProvider)
    .map(([id, list]) => ({ id, def: getProviderDef(id), count: list.length }))
    .filter(a => a.def?.requiresCli && !a.def.retired && a.id !== 'ollama' && (a.count > 0 || a.id === 'claude'))
    .map(a => ({ id: a.id, label: AGENT_NAMES[a.id] ?? a.def?.label ?? a.id, count: a.count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

  const shownSources = marketplaces.slice(0, SOURCES_SHOWN);
  const moreSources = marketplaces.length - shownSources.length;

  return (
    <div className="flex flex-col gap-[18px]">
      <ExtensionsBlock id="skills" title="Installed">
        <ExtensionsRow
          label="Skills"
          value={skills.length === 0
            ? 'none yet'
            : `${personal} personal · ${fromPlugins} from plugins · ${fromProjects} from projects`}
          right={<span className="font-mono text-[12.5px] text-foreground">{skills.length}</span>}
        />
        <ExtensionsRow
          label="Check for new skills"
          value={checkedAt ? `last checked ${checkedAt}` : undefined}
          right={
            <Button
              size="sm"
              onClick={handleCheck}
              disabled={!hasElectron || checking}
              title={hasElectron ? undefined : 'Only in the desktop app.'}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
              {checking ? 'Checking' : 'Check now'}
            </Button>
          }
        />
      </ExtensionsBlock>

      {agents.length > 0 && (
        <ExtensionsBlock id="skills-agents" title="Your coding agents">
          {agents.map(a => (
            <ExtensionsRow
              key={a.id}
              label={a.label}
              right={
                <span className={`font-mono text-[11.5px] ${a.count ? 'text-text-secondary' : 'text-muted-foreground'}`}>
                  {a.count ? plural(a.count, 'skill') : 'none'}
                </span>
              }
            />
          ))}
        </ExtensionsBlock>
      )}

      <ExtensionsBlock
        id="skills-sources"
        title="Sources"
        count={sourcesError || sourcesLoading ? undefined : marketplaces.length}
      >
        {sourcesError ? (
          <ExtensionsRow
            lead={<span className="w-2 h-2 bg-status-error" />}
            label="Could not reach the sources"
            value={<span className="text-status-error" title={sourcesError}>
              {sourcesTriedAt ? `no connection · tried ${sourcesTriedAt}` : 'no connection'}
            </span>}
            right={
              <Button size="sm" onClick={handleRetrySources} disabled={sourcesLoading}>
                <RefreshCw className={`w-3.5 h-3.5 ${sourcesLoading ? 'animate-spin' : ''}`} />
                Try again
              </Button>
            }
          />
        ) : sourcesLoading && marketplaces.length === 0 ? (
          <ExtensionsRow label="Reading the sources" right={<BrandSpinner size={26} label="Reading the sources" />} />
        ) : marketplaces.length === 0 ? (
          <ExtensionsRow label="No source" />
        ) : (
          <>
            {shownSources.map(m => (
              <ExtensionsRow
                key={m.id}
                label={m.name}
                right={<span className="font-mono text-[11.5px] text-text-secondary">{m.description}</span>}
              />
            ))}
            {moreSources > 0 && <ExtensionsRow label={`and ${moreSources} more`} />}
          </>
        )}
      </ExtensionsBlock>
    </div>
  );
};
