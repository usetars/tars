'use client';

import { useEffect, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { Button } from '@/components/ui';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import type { ClaudeInfo, ClaudeSettings } from './types';

interface GitSectionProps {
  settings: ClaudeSettings | null;
  /** `claudeVersion` empty: no claude answered, so the switch has nothing to write into. */
  info?: ClaudeInfo | null;
}

const TRAILER = 'Co-Authored-By: Claude <noreply@anthropic.com>';

/**
 * Settings, Git (frames 7.01 to 7.04 of design/settings-1812/c7-workspace.pen).
 *
 * One switch, Claude Code's own `includeCoAuthoredBy`, written the moment it is
 * flipped (that key alone, never the page's snapshot), and a commit drawn under
 * it that gains or loses the line, so nobody has to read what it does. A save
 * that fails says Not saved in its row, with Retry, and is never tried again by itself.
 */
export const GitSection = ({ settings, info }: GitSectionProps) => {
  const [on, setOn] = useState(settings?.includeCoAuthoredBy ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { setOn(settings?.includeCoAuthoredBy ?? false); }, [settings?.includeCoAuthoredBy]);
  // The page's snapshot is read once, when Settings opens, and this switch writes past it: so the file is read again
  // each time Git is opened, or a switch turned on, left for Memory and come back to would show off (audit of #960, B1).
  useEffect(() => {
    let live = true;
    void window.electronAPI?.settings?.get().then(read => {
      if (live && read && typeof read.includeCoAuthoredBy === 'boolean') setOn(read.includeCoAuthoredBy);
    }).catch(() => { /* the snapshot stays: what the page was handed */ });
    return () => { live = false; };
  }, []);

  const missing = !!info && !info.claudeVersion;

  const save = async (next: boolean) => {
    if (!window.electronAPI?.settings) return;
    setOn(next);
    setSaving(true);
    setError(null);
    try {
      const result = await window.electronAPI.settings.save({ includeCoAuthoredBy: next });
      if (!result.success) setError(result.error || 'Tars could not write Claude Code\'s settings');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingsRow
        label="Add Claude as co-author"
        control={
          <div className="flex items-center gap-3">
            {missing && <span data-settings-state className="font-mono text-[11px] whitespace-nowrap text-muted-foreground">Not installed</span>}
            {error && !missing && <span data-settings-error title={error} className="font-mono text-[11px] whitespace-nowrap text-danger">Not saved</span>}
            {error && !missing && <Button size="sm" onClick={() => void save(on)} disabled={saving}><RotateCw className="mr-1.5 h-3.5 w-3.5" />Retry</Button>}
            <span title={missing ? 'Install Claude Code first' : undefined}>
              <Toggle
                enabled={on && !missing}
                disabled={missing || saving}
                label="Add Claude as co-author"
                onChange={() => void save(!on)}
              />
            </span>
          </div>
        }
      />
      <div className="px-4 pt-3 pb-4">
        <p className="mb-2 text-[11.5px] text-muted-foreground">Preview</p>
        <div data-commit-preview className="flex flex-col gap-0.5 border border-border bg-term-bg px-4 py-3.5 font-mono text-[11.5px] text-text-secondary">
          <p className="flex gap-2.5 text-[11px]"><span className="text-primary">a41c9e2</span><span className="text-muted-foreground">Harbor-Claude · 14:02</span></p>
          <p className="mt-1.5 text-foreground">fix: the scroll lock holds while you read</p>
          <p className="mt-3">Keep the view where it is when new output arrives.</p>
          {on && !missing && <p data-commit-trailer className="mt-3 text-primary">{TRAILER}</p>}
        </div>
      </div>
    </>
  );
};
