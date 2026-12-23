'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, Circle, CircleCheck, CircleDot, CircleX, Plus } from 'lucide-react';
import { Button, Dropdown, PasswordInput, StatusSquare } from '@/components/ui';
import type { KeyProvider, ProgramAccounts, ProgramKey, useSetupPrograms } from '@/hooks/useSetupPrograms';
import { SECRET_MASK } from '@/lib/secret-settings';
import {
  lookingLine, programAction, programSteps, PROGRAMS, readyCount, stateTone, stateWord,
  type ProgramDef, type ProgramId, type ProgramStep,
} from '@/lib/setup-programs';

type Setup = ReturnType<typeof useSetupPrograms>;

const INK = {
  checking: 'text-text-muted', ready: 'text-status-running', installed: 'text-text-muted', 'to-install': 'text-text-muted',
  'to-connect': 'text-status-waiting', progress: 'text-accent-ink', refused: 'text-status-error',
} as const;

/**
 * The programs, one row each, all alike (1.28 to 1.31): its words, its state, and the way into its page. What a row says and
 * offers comes from its state alone (lib/setup-programs.ts), so one more state, or its button, is drawn here once for all.
 */
export function Programs({ setup, onOpen }: { setup: Setup; onOpen: (id: ProgramId) => void }) {
  const looking = lookingLine(setup.states);
  return (
    <>
      <div className="min-h-8 shrink-0 flex flex-wrap items-center gap-x-2 font-mono text-[12.5px] text-text-muted">
        <span data-agents-count>{readyCount(setup.states, setup.keysSet)}</span>
        <span className="flex-1" />
        {looking && <span role="status">{looking}</span>}
      </div>
      <ul className="flex flex-col">
        {PROGRAMS.map(({ id, word, also }) => {
          const state = setup.states[id];
          const action = programAction(id, state);
          return (
            <li key={id} data-agent={id} className="h-10 shrink-0 flex items-center gap-3 border-b border-border">
              <span className="w-[128px] shrink-0 truncate text-sm font-medium text-foreground">{word}</span>
              <span className="w-[150px] shrink-0 truncate font-mono text-[12px] text-text-muted" title={also}>{also}</span>
              <span className={`min-w-0 flex-1 flex items-center gap-1.5 font-mono text-[12.5px] ${INK[state.kind]}`}>
                <StatusSquare size={8} tone={stateTone(state)} />
                <span data-agent-state title={stateWord(state)} className="truncate">{stateWord(state)}</span>
              </span>
              {action && <Button size="sm" className="shrink-0" aria-label={`${action}, ${word}`} onClick={() => onOpen(id)}>{action}</Button>}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** Under the title of a program's page: who makes it, and the way back to the list. */
export function ProgramHead({ by, onAll }: { by: string; onAll: () => void }) {
  return (
    <>
      <p className="font-mono text-[13.5px] text-text-secondary">{by}</p>
      <div className="h-2 shrink-0" />
      <button type="button" onClick={onAll} className="self-start shrink-0 h-8 flex items-center gap-1.5 text-[13px] text-text-secondary hover:text-foreground cursor-pointer">
        <ArrowLeft aria-hidden className="w-3.5 h-3.5" />All agents
      </button>
    </>
  );
}

const MARKS = {
  done: { Icon: CircleCheck, ink: 'text-success', title: 'text-foreground', said: 'done' },
  now: { Icon: CircleDot, ink: 'text-accent-ink', title: 'font-semibold text-foreground', said: 'to do' },
  later: { Icon: Circle, ink: 'text-text-muted', title: 'text-text-muted', said: 'later' },
  refused: { Icon: CircleX, ink: 'text-danger', title: 'font-semibold text-foreground', said: 'refused' },
} as const;

function Step({ n, step, children }: { n: number; step: ProgramStep; children?: ReactNode }) {
  const { Icon, ink, title, said } = MARKS[step.mark];
  return (
    <li data-program-step data-mark={step.mark} className="py-3.5 flex flex-col gap-2 border-b border-border">
      <p className="flex items-center gap-2.5">
        <Icon aria-label={said} className={`w-4 h-4 shrink-0 ${ink}`} />
        <span data-step-title className={`whitespace-pre text-[14.5px] ${title}`}>{`${n}  ${step.title}`}</span>
        {step.aside && <span data-step-aside className="ml-auto shrink-0 font-mono text-[12.5px] text-text-muted">{step.aside}</span>}
      </p>
      {(step.text || children) && (
        <div className="pl-[26px] pt-0.5 flex flex-col gap-2.5">
          {step.text && <p data-step-text className={`font-mono text-[13px] ${step.mark === 'refused' ? 'text-danger' : 'text-text-muted'}`}>{step.text}</p>}
          {children}
        </div>
      )}
    </li>
  );
}

/**
 * A program's page, the same for every one (1.32 to 1.66): its steps, and in the second what it takes: its accounts where it
 * has some, the key Tars hands it where it takes one.
 */
export function ProgramPage({ program, setup, onSignIn }: { program: ProgramDef; setup: Setup; onSignIn: (accountId?: string) => void }) {
  const steps = programSteps(program.id, setup.facts[program.id]);
  const found = setup.facts[program.id].found === true;
  const accounts = setup.accounts[program.id];
  const key = setup.programKey(program.id);
  return (
    <ol data-program={program.id} className="flex flex-col border-t border-border">
      {steps.map((step, i) => {
        const takes = i === 1 && found;
        // Its accounts say it, one line each.
        const said = takes && accounts?.rows.length ? { ...step, text: step.mark === 'refused' ? step.text : '' } : step;
        return (
          <Step key={step.title} n={i + 1} step={said}>
            {takes && accounts && <Accounts accounts={accounts} onSignIn={onSignIn} />}
            {takes && key && <KeyLine label={`${key.name} API key`} program={key} save={(value, envVar) => key.save({ key: value, ...(envVar ? { envVar } : {}) })} />}
          </Step>
        );
      })}
    </ol>
  );
}

function Accounts({ accounts: { rows, another }, onSignIn }: { accounts: ProgramAccounts; onSignIn: (accountId?: string) => void }) {
  return (
    <>
      <ul className="flex flex-col">
        {rows.map(a => (
          <li key={a.id} data-program-account={a.id} className="min-h-[38px] flex items-center gap-3">
            <StatusSquare size={8} tone={a.signedIn ? 'running' : a.signedIn === false ? 'waiting' : 'idle'} />
            <span title={a.name} className="w-[130px] shrink-0 truncate text-[14.5px] font-medium text-foreground">{a.name}</span>
            <span className="font-mono text-[12.5px] text-text-muted">{a.signedIn ? 'signed in' : a.signedIn === false ? 'not signed in' : 'checking'}</span>
            <span className="flex-1" />
            {a.use && <span className="font-mono text-[12px] text-text-muted">{a.use}</span>}
            {a.signedIn === false && <Button size="sm" variant="primary" onClick={() => onSignIn(a.id)}>Sign in</Button>}
          </li>
        ))}
      </ul>
      {/* The first one signs in before a second is added. */}
      {another && rows.some(a => a.signedIn) && (
        <Button size="sm" className="self-start" disabledReason={another === true ? undefined : another} onClick={() => onSignIn()}><Plus aria-hidden className="w-[15px] h-[15px]" />Add an account</Button>
      )}
    </>
  );
}

/** A key given to Tars: typed here, kept by main, never shown again. */
function KeyLine({ label, program, isSet, save }: {
  label: string; program?: ProgramKey; isSet?: boolean; save: (value: string, envVar?: string) => Promise<string | null>;
}) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const state = program?.state;
  const envVar = picked ?? state?.envVar ?? '';
  const unnamed = !!state?.envVarRequired && !envVar;

  const submit = async () => {
    setBusy(true);
    const refused = await save(draft.trim(), picked ?? undefined);
    setError(refused);
    if (!refused) setDraft('');
    setBusy(false);
  };

  return (
    <form className="flex flex-col gap-1.5" onSubmit={e => { e.preventDefault(); if (draft.trim() && !busy && !unnamed) void submit(); }}>
      <div className="flex items-center gap-2.5">
        {state && (state.envVarFixed || state.envVarChoices.length === 0
          ? envVar && <span className="h-10 shrink-0 flex items-center px-3 border border-border-accent font-mono text-[13.5px] text-foreground">{envVar}</span>
          : (
            <Dropdown
              className="w-[230px] shrink-0" mono ariaLabel={`${program?.name} key variable`} value={envVar} onChange={setPicked}
              options={state.envVarChoices.map(choice => ({ value: choice, label: choice }))}
            />
          ))}
        <PasswordInput
          className="min-w-0 flex-1" aria-label={label} autoComplete="off" value={draft} onChange={e => setDraft(e.target.value)}
          placeholder={state?.hasKey || isSet ? SECRET_MASK : 'Paste a key'}
        />
        <Button type="submit" variant="primary" disabled={!draft.trim() || unnamed} busy={busy} busyLabel="Saving">Save</Button>
      </div>
      {error && <p role="alert" className="text-[12.5px] text-danger">{error}</p>}
    </form>
  );
}

/** The page of the API keys (1.58 and 1.60): each provider, what reaches it, and its key once its line is opened. */
export function KeyProviders({ providers }: { providers: KeyProvider[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <ul className="flex flex-col border-t border-border">
      {providers.map(p => {
        const line = (
          <>
            <span className="text-sm font-medium text-foreground">{p.name}</span>
            <span className="flex-1" />
            <span className="font-mono text-[12px] text-text-muted">{p.how}</span>
            {p.set && <span className="font-mono text-[12px] text-status-running">key set</span>}
          </>
        );
        const { save } = p;
        return (
          <li key={p.id} data-key-provider={p.id} className="border-b border-border">
            {save ? (
              <button type="button" aria-expanded={open === p.id} onClick={() => setOpen(o => o === p.id ? null : p.id)} className="w-full h-8 flex items-center gap-3 px-3 text-left hover:bg-secondary cursor-pointer">{line}</button>
            ) : <div className="h-8 flex items-center gap-3 px-3">{line}</div>}
            {save && open === p.id && <div className="px-3 pb-3.5"><KeyLine label={`${p.name} API key`} isSet={p.set} save={save} /></div>}
          </li>
        );
      })}
    </ul>
  );
}
