'use client';

import { useState } from 'react';
import type { AgentTemplate, AgentTemplateInput, AgentCharacter, AgentProvider } from '@/types/electron';
import { Button, Chip, DialogShell, Dropdown, Input, Label, SegmentedControl, Textarea } from '@/components/ui';
import type { SegmentedOption } from '@/components/ui';
import { getProviderDef, offeredProviders } from '@/lib/providers';
import { modeOnServer, type StartingRun } from '@/lib/starting-cli';

type PermissionMode = 'normal' | 'auto' | 'bypass';
const PERMISSION_MODES: SegmentedOption<PermissionMode>[] = [
  { value: 'normal', label: 'Ask each time' },
  { value: 'auto', label: 'Run freely' },
  { value: 'bypass', label: 'Skip all checks' },
];

interface TemplateFormDialogProps {
  initialTemplate?: AgentTemplate | null;
  installedSkills: string[];
  /** What a new template opens on: a program the user has. */
  starting?: StartingRun | null;
  onClose: () => void;
  onSubmit: (input: AgentTemplateInput) => Promise<{ success: boolean; error?: string }>;
  /** Only for a built-in that has been overridden - drops the override. */
  onReset?: () => void;
}

export function TemplateFormDialog({ initialTemplate, installedSkills, starting, onClose, onSubmit, onReset }: TemplateFormDialogProps) {
  const [displayName, setDisplayName] = useState(initialTemplate?.displayName ?? '');
  const [description, setDescription] = useState(initialTemplate?.description ?? '');
  // Kept in the template and carried through an edit, but no longer asked:
  // nothing draws a template's icon or an agent's character. An agent made
  // from it is shown by the mark its name draws.
  const icon = initialTemplate?.icon ?? '🤖';
  const character: AgentCharacter = initialTemplate?.character ?? 'robot';
  const own = initialTemplate?.provider;
  const [chosen, setChosen] = useState<AgentProvider | null>(null);
  const provider = chosen ?? own ?? starting?.provider ?? 'claude';
  // A template already on a provider that takes no new agent still names it.
  const offered = offeredProviders().map(p => p.id as AgentProvider);
  const providers = own && !offered.includes(own) ? [...offered, own] : offered;
  // The model and the server are kept with the program they were chosen for, and not asked: another one has its own.
  const from = own ? initialTemplate : starting;
  const kept = from && provider === from.provider ? from : null;
  const model = kept?.model;
  const endpointId = kept?.endpointId;
  const [asked, setPermissionMode] = useState<PermissionMode>(initialTemplate?.permissionMode ?? 'normal');
  const permissionMode = modeOnServer(asked, provider, endpointId);
  const [skills, setSkills] = useState<string[]>(initialTemplate?.skills ?? []);
  const [skillFilter, setSkillFilter] = useState('');
  const [savedPrompt, setSavedPrompt] = useState(initialTemplate?.savedPrompt ?? '');

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function toggleSkill(name: string) {
    setSkills(prev => prev.includes(name) ? prev.filter(s => s !== name) : [...prev, name]);
  }

  async function handleSubmit() {
    if (!displayName.trim()) {
      setError('Name is required');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const result = await onSubmit({
        displayName: displayName.trim(),
        description: description.trim(),
        icon: icon.trim() || '🤖',
        character,
        provider,
        model,
        endpointId,
        permissionMode,
        skills,
        savedPrompt: savedPrompt.trim() || undefined,
      });
      if (!result.success) {
        setError(result.error ?? 'Failed to save template');
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save template');
    } finally {
      setSubmitting(false);
    }
  }

  const allSkills = Array.from(new Set([...installedSkills, ...skills])).sort();
  const needle = skillFilter.trim().toLowerCase();
  // A selected skill stays visible whatever the filter says, so it can always
  // be unselected without clearing the box first.
  const shownSkills = needle
    ? allSkills.filter(s => s.toLowerCase().includes(needle) || skills.includes(s))
    : allSkills;
  const hiddenCount = allSkills.length - shownSkills.length;

  return (
    <DialogShell
      onClose={onClose}
      width={680}
      title={initialTemplate ? 'Edit template' : 'New template'}
      subtitle={initialTemplate
        ? 'Changes apply to the agents you start from it next.'
        : 'It becomes an option wherever you create an agent.'}
      footerLeft={onReset && (
        <Button variant="secondary" size="md" onClick={onReset} disabled={submitting}>
          Reset to built-in
        </Button>
      )}
      footerRight={
        <>
          <Button variant="secondary" size="md" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="md"
            onClick={handleSubmit}
            disabled={!displayName.trim()}
            busy={submitting}
            busyLabel="Saving"
          >
            {initialTemplate ? 'Save changes' : 'Create template'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <Label>Name</Label>
          <Input
            value={displayName}
            onChange={e => setDisplayName(e.target.value)}
            maxLength={40}
            placeholder="e.g. Mobile App Engineer"
          />
        </div>

        <div>
          <Label>Short description</Label>
          <Input
            value={description}
            onChange={e => setDescription(e.target.value)}
            maxLength={120}
            placeholder="What does this agent do? (one sentence)"
          />
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>Provider</Label>
            <Dropdown
              ariaLabel="Provider"
              value={provider}
              options={providers.map(p => ({ value: p, label: getProviderDef(p)?.label ?? p }))}
              onChange={v => setChosen(v as AgentProvider)}
            />
          </div>
        </div>

        <div>
          <Label>How careful?</Label>
          <SegmentedControl
            // Claude Code cannot run freely on a server of models: main would refuse the agent (BAC-964).
            options={PERMISSION_MODES.filter(o => modeOnServer(o.value, provider, endpointId) === o.value)}
            value={permissionMode}
            onChange={setPermissionMode}
            ariaLabel="How careful?"
          />
        </div>

        <div>
          <Label>
            Skills{' '}
            <span className="text-muted-foreground font-normal">
              {skills.length} of {allSkills.length} selected
            </span>
          </Label>
          {allSkills.length === 0 ? (
            <p className="text-xs text-muted-foreground italic">No skills installed yet - visit the Skills page to install some.</p>
          ) : (
            <>
            {/* A filter, and room for more than three rows. The list was a
                160px box with no way through it, so a user with thirty skills
                installed saw the first few and reasonably concluded the rest
                were not on offer. */}
            {allSkills.length > 8 && (
              <Input
                mono
                value={skillFilter}
                onChange={e => setSkillFilter(e.target.value)}
                placeholder="filter skills"
                className="mb-2"
              />
            )}
            <div className="flex flex-wrap gap-1.5 max-h-64 overflow-y-auto p-2 border border-border bg-secondary/30">
              {shownSkills.length === 0 && (
                <p className="text-xs text-muted-foreground italic">
                  No skill matches &ldquo;{skillFilter}&rdquo;.
                </p>
              )}
              {shownSkills.map(skill => {
                const installed = installedSkills.includes(skill);
                return (
                  <Chip
                    key={skill}
                    active={skills.includes(skill)}
                    // A square, not a colour on the label: the chip's own box
                    // already carries the selected state.
                    marker={installed ? undefined : 'bg-status-waiting'}
                    onClick={() => toggleSkill(skill)}
                    title={installed ? undefined : 'Skill not installed'}
                  >
                    {skill}
                  </Chip>
                );
              })}
            </div>
            {hiddenCount > 0 && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                {hiddenCount} more hidden by the filter.
              </p>
            )}
            </>
          )}
        </div>

        <div>
          <Label>System prompt (optional)</Label>
          <Textarea
            value={savedPrompt}
            onChange={e => setSavedPrompt(e.target.value)}
            rows={4}
            placeholder="Tell the agent how to behave. e.g. 'You are a senior frontend engineer…'"
          />
        </div>

        {error && (
          <p className="text-[11px] text-danger bg-danger/10 border border-danger/30 px-2 py-1.5">{error}</p>
        )}
      </div>
    </DialogShell>
  );
}
