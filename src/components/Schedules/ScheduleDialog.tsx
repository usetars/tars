'use client';

import { useEffect, useState } from 'react';
import { Bot, CircleUser, X } from 'lucide-react';
import { Button, DialogShell, FieldError, Input, Label, Textarea, Toggle } from '@/components/ui';
import { askHermes, troubleTitle, type HermesTrouble } from '@/components/KanbanBoard/hermes-error';
import { jobName, jobState, type CronJob } from '@/app/crons/job-words';
import { scheduleExpression } from '@/app/crons/schedule-text';
import type { HermesProfile } from '@/types/electron';
import { GivenTo, type GivenToGroup } from './GivenTo';
import { ScheduleChoices } from './ScheduleField';

/** The cross at the top right of the page's dialogs, beside Escape. */
export function CloseButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" aria-label="Close" onClick={onClick} className="w-8 h-8 shrink-0 flex items-center justify-center border border-border-accent text-text-secondary hover:text-foreground hover:bg-secondary transition-colors cursor-pointer">
      <X aria-hidden className="w-4 h-4" />
    </button>
  );
}

const DEFAULT_SCHEDULE = '0 9 * * *';

/** What a save came to: nothing to say, or why not, `made` when the schedule is there all the same. */
interface Outcome { problem?: string; made?: boolean }

const said = (trouble: HermesTrouble) => trouble.words || troubleTitle(trouble);

/**
 * A new schedule, blank or filled from one it duplicates, or an edit of one Hermes holds (10.09 to 10.11, 10.28 and
 * 10.30 of design/b/schedules.pen). An edit sends what was changed and nothing else: Hermes does not read an hour back
 * that nobody touched. A refusal stays here in Hermes's words, with everything that was typed.
 */
export function ScheduleDialog({ job, from, onClose, onSaved }: {
  /** The one to edit; null for a new one. */
  job: CronJob | null;
  /** With no `job`, the one it copies. */
  from?: CronJob;
  onClose: () => void;
  /** Hermes has it. `problem`, in its words: it was made, and left active when it should have been paused. */
  onSaved: (problem?: string) => void;
}) {
  const [start] = useState(() => {
    const source = job ?? from;
    return {
      name: source ? jobName(source) : '',
      prompt: source?.prompt ?? '',
      schedule: source ? scheduleExpression(source) : DEFAULT_SCHEDULE,
      active: source ? jobState(source) !== 'paused' : true,
      profile: source?.profile || source?.profile_name || '',
    };
  });
  const [name, setName] = useState(start.name);
  const [prompt, setPrompt] = useState(start.prompt);
  const [schedule, setSchedule] = useState<string | null>(start.schedule);
  const [active, setActive] = useState(start.active);
  const [profile, setProfile] = useState(start.profile);
  const [profiles, setProfiles] = useState<HermesProfile[]>([]);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  useEffect(() => {
    if (job) return;
    let live = true;
    void askHermes(() => window.electronAPI?.hermes?.profiles?.()).then(reply => {
      if (!live) return;
      if (!reply.ok) { setRefusal(reply.trouble.words); return; }
      setProfiles(reply.answer.profiles);
      setProfile(chosen => chosen || reply.answer.profiles.find(one => one.isDefault)?.name || '');
    });
    return () => { live = false; };
  }, [job]);

  const groups: GivenToGroup[] = [
    { label: 'Hermes profiles', icon: CircleUser, options: profiles.map(one => ({ value: one.name, label: one.label })) },
    // Empty, so not drawn, until a schedule can be given to an agent (10.28).
    { label: 'Agents', icon: Bot, options: [] },
  ];

  const create = async (): Promise<Outcome> => {
    let made = false;
    const reply = await askHermes(async () => {
      const answer = await window.electronAPI?.hermes?.cronCreate?.({ name: name.trim(), schedule: schedule!, prompt, active, ...(profile ? { profile } : {}) });
      made = !!answer && !answer.success && !!answer.leftActive;
      return answer;
    });
    return reply.ok ? {} : { made, problem: said(reply.trouble) };
  };

  const save = async (edited: CronJob): Promise<Outcome> => {
    const hermes = window.electronAPI?.hermes;
    const updates = {
      ...(name.trim() !== start.name ? { name: name.trim() } : {}),
      ...(schedule !== start.schedule ? { schedule } : {}),
      ...(prompt !== start.prompt ? { prompt } : {}),
    };
    if (Object.keys(updates).length) {
      const reply = await askHermes(() => hermes?.cronUpdate({ jobId: edited.id, updates, profile: edited.profile }));
      if (!reply.ok) return { problem: said(reply.trouble) };
    }
    if (active !== start.active) {
      const reply = await askHermes(() => hermes?.cronAction({ action: active ? 'resume' : 'pause', jobId: edited.id, profile: edited.profile }));
      if (!reply.ok) return { problem: said(reply.trouble) };
    }
    return {};
  };

  const submit = async () => {
    setSaving(true);
    setRefusal(null);
    const { made, problem } = await (job ? save(job) : create());
    setSaving(false);
    // Asked again, one already made would be made twice.
    if (problem && !made) setRefusal(problem);
    else onSaved(problem);
  };

  const close = () => { if (!saving) onClose(); };
  const ready = schedule !== null && !!name.trim() && (!!job || !!prompt.trim());
  const verb = job ? 'Save' : 'Create';
  return (
    <DialogShell
      onClose={close}
      width={720}
      title={job ? 'Edit schedule' : 'New schedule'}
      headerRight={<CloseButton onClick={close} />}
      footerRight={
        <>
          <Button size="lg" onClick={close} disabled={saving}>Cancel</Button>
          <Button size="lg" variant="primary" onClick={() => void submit()} disabled={!ready} busy={saving} busyLabel={job ? 'Saving' : 'Creating'}>{verb}</Button>
        </>
      }
    >
      <div className="flex flex-col gap-6">
        <div className="flex gap-6">
          <div className="flex-1 min-w-0">
            <Label>Name</Label>
            <Input aria-label="Name" value={name} onChange={e => setName(e.target.value)} />
          </div>
          <div className="w-[240px] shrink-0">
            {job ? (
              <>
                <Label>Profile</Label>
                <Input aria-label="Profile" readOnly value={job.profile_name || job.profile || 'default'} />
              </>
            ) : <GivenTo value={profile} groups={groups} onChange={setProfile} />}
          </div>
        </div>
        <ScheduleChoices initial={start.schedule} onChange={setSchedule} refused={!!refusal && /schedule/i.test(refusal)} />
        <div>
          <Label>Prompt</Label>
          <Textarea aria-label="Prompt" className="h-[84px]" value={prompt} onChange={e => setPrompt(e.target.value)} />
        </div>
        <div className="flex items-center gap-2.5">
          <Toggle enabled={active} label="Active" onChange={() => setActive(was => !was)} />
          <span aria-hidden className="text-[14px] text-foreground">Active</span>
        </div>
        {/* Hermes lists the forms it takes, one a line. */}
        {refusal && <div role="alert" className="whitespace-pre-line"><FieldError>{refusal}</FieldError></div>}
      </div>
    </DialogShell>
  );
}
