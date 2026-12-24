'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowLeft, ArrowRight, CircleCheck, CircleSlash } from 'lucide-react';
import { FirstProject, Footer } from '@/components/FirstRun/FirstProject';
import { ClaudeAccountLoginModal } from '@/components/Settings/ClaudeAccountLoginModal';
import { Button } from '@/components/ui';
import { useElectronAgents, useElectronFS } from '@/hooks/useElectron';
import { useSetupPrograms } from '@/hooks/useSetupPrograms';
import { conversationsApi } from '@/lib/first-project';
import {
  advance, change, fleetLine, goBack, kicker, resumeAt, SETUP_KEY, shownSteps, stepRows,
  type SetupProgress, type SetupStepId,
} from '@/lib/setup-assistant';
import { blockedLine, canContinue, PROGRAMS, readyNames, type ProgramId } from '@/lib/setup-programs';
import { KeyProviders, ProgramHead, ProgramPage, Programs } from './Programs';
import type { SceneName } from './scenes';
import { Stage } from './Stage';

/** Neither the Tars account nor dictation has an engine in the app yet: their steps come with them. */
const STEPS = shownSteps({ account: false, dictation: false });
const SCENE: Record<SetupStepId, SceneName> = {
  welcome: 'welcome', account: 'account', agents: 'agents', project: 'project', dictation: 'dictation', ready: 'ready',
};
const ICON = 'w-[15px] h-[15px]';

/**
 * The setup assistant (3.0.0, DES-198; frames 1.19 to 1.86 and A1 to A7 of design/b/first-launch.pen): what a new user
 * goes through once, one step at a time, over the whole window. Left in the middle, it opens where it was left.
 * Finished, it is the list Settings opens (1.20), each line with its Change.
 *
 * It sends nothing online by itself (BAC-1107): a sign-in is the only thing that opens the browser, on its button.
 */
export default function SetupAssistant() {
  const { agents, isLoading } = useElectronAgents();
  // The fleet is read first: a Tars that already has agents opens on the list.
  return isLoading ? null : <Assistant agents={agents} />;
}

function Assistant({ agents }: { agents: ReturnType<typeof useElectronAgents>['agents'] }) {
  const router = useRouter();
  const [progress, setProgress] = useState<SetupProgress>(() => (
    resumeAt(localStorage.getItem(SETUP_KEY), STEPS, agents.length > 0, new URLSearchParams(window.location.search).get('step'))
  ));
  const setup = useSetupPrograms();
  const agentsReady = canContinue(setup.states);
  // The program whose page is open, in the Agents step.
  const [opened, setOpened] = useState<ProgramId | null>(null);
  const { projects } = useElectronFS();
  const conversations = conversationsApi();
  const [signingIn, setSigningIn] = useState<{ accountId?: string } | null>(null);
  const [added, setAdded] = useState(false);

  // Without the conversations' channels there is no first project to show: the first run's own steps do it, on Home.
  const nowhere = !conversations && !progress.finished;
  useEffect(() => {
    if (nowhere) router.replace('/');
    else localStorage.setItem(SETUP_KEY, JSON.stringify(progress));
  }, [progress, nowhere, router]);

  const above = kicker(progress, STEPS);
  const next = () => { setAdded(false); setOpened(null); setProgress(p => advance(p, STEPS)); };
  const back = <Button onClick={() => setProgress(p => goBack(p, STEPS))}><ArrowLeft className={ICON} />Back</Button>;
  // Written before the page goes: the effect above would not run any more.
  const openTars = () => {
    localStorage.setItem(SETUP_KEY, JSON.stringify(advance(progress, STEPS)));
    router.replace('/');
  };
  const close = () => { if (window.history.length > 1) router.back(); else router.replace('/'); };

  const facts: Fact[] = [
    { step: 'agents', title: 'Agents', done: agentsReady, text: readyNames(setup.states) || 'none ready' },
    { step: 'project', title: progress.finished ? 'First project' : 'Projects', done: agents.length > 0, text: fleetLine(agents) || 'none' },
  ];

  if (nowhere) return null;
  let page: ReactNode;
  if (progress.at === 'project' && conversations) {
    page = (
      <FirstProject
        api={conversations} kicker={above} starting={setup.starting} folders={projects.filter(p => p.custom).map(p => p.path)}
        taken={[...new Set(agents.map(a => a.projectPath))]}
        onBack={() => setProgress(p => goBack(p, STEPS))} onAdded={() => setAdded(true)} onContinue={next}
      />
    );
  } else if (progress.at === 'ready') {
    page = progress.finished ? (
      <Page label="Setup assistant" above="Settings · General · Setup assistant" title="Setup assistant" footer={<Footer><Button variant="primary" onClick={close}>Close</Button></Footer>}>
        <Facts facts={facts} onChange={step => setProgress(p => change(p, step))} fixed={conversations ? undefined : 'project'} />
      </Page>
    ) : (
      <Page label="Ready" above={above} title="Tars is ready" footer={<Footer back={back}><Button variant="primary" onClick={openTars}><ArrowRight className={ICON} />Open Tars</Button></Footer>}>
        <Facts facts={facts} />
      </Page>
    );
  } else if (progress.at === 'agents') {
    const program = PROGRAMS.find(p => p.id === opened);
    const all = () => setOpened(null);
    page = (
      <Page
        label="Agents" above={above} title={program?.word ?? 'Your agents'}
        head={program && <ProgramHead by={program.by} onAll={all} />}
        footer={(
          <Footer back={program ? <Button onClick={all}><ArrowLeft className={ICON} />Back</Button> : back}>
            <Button variant="primary" disabledReason={blockedLine(setup.states) ?? undefined} onClick={next}><ArrowRight className={ICON} />Continue</Button>
          </Footer>
        )}
      >
        {!program ? <Programs setup={setup} onOpen={setOpened} />
          : program.id === 'keys' ? <KeyProviders providers={setup.providers} />
            : <ProgramPage key={program.id} program={program} setup={setup} onSignIn={accountId => setSigningIn({ accountId })} />}
      </Page>
    );
  } else {
    page = (
      <Page label="Welcome" above={above} title="Welcome to Tars" footer={<Footer><Button variant="primary" onClick={next}><ArrowRight className={ICON} />Start</Button></Footer>} />
    );
  }

  return (
    <div data-setup-assistant={progress.at} className="h-screen flex bg-background">
      <Stage scene={added ? 'team' : SCENE[progress.at]} rows={stepRows(progress, STEPS)} />
      {/* Its own state per step: a step opened again reads again. */}
      <main key={progress.at} className="min-w-0 flex-1 h-full">{page}</main>
      {signingIn && <ClaudeAccountLoginModal accountId={signingIn.accountId} onClose={() => setSigningIn(null)} />}
    </div>
  );
}

/** A step's page: where it is, its title, what it holds, its buttons at the bottom. */
function Page({ label, above, title, head, footer, children }: { label: string; above: string; title: string; head?: ReactNode; footer: ReactNode; children?: ReactNode }) {
  return (
    <section
      role="region" aria-label={label}
      className="h-full overflow-y-auto flex flex-col gap-2 px-14 pt-10 pb-7 min-[1600px]:gap-3 min-[1600px]:px-20 min-[1600px]:pt-[72px] min-[1600px]:pb-10 min-[2560px]:gap-3.5 min-[2560px]:px-[140px] min-[2560px]:pt-[120px] min-[2560px]:pb-16"
    >
      <p className="font-mono text-[12px] text-text-muted whitespace-pre">{above}</p>
      <h1 className="text-[28px] min-[1600px]:text-[36px] min-[2560px]:text-[44px] leading-[1.2] font-semibold tracking-[-1px] text-foreground">{title}</h1>
      {head ?? <div className="h-3 shrink-0" />}
      {children}
      {footer}
    </section>
  );
}

interface Fact { step: SetupStepId; title: string; done: boolean; text: string }

/** What Tars has, one line per step. `onChange`: the list reopened from Settings. `fixed`: a line this Tars cannot change here. */
function Facts({ facts, onChange, fixed }: { facts: Fact[]; onChange?: (step: SetupStepId) => void; fixed?: SetupStepId }) {
  return (
    <ul className="flex flex-col">
      {facts.map(f => {
        const Icon = f.done ? CircleCheck : CircleSlash;
        return (
          <li key={f.step} data-fact={f.step} className="h-11 shrink-0 flex items-center gap-3 border-b border-border">
            <Icon aria-hidden className={`w-4 h-4 shrink-0 ${f.done ? 'text-success' : 'text-text-muted'}`} />
            <span className="w-[170px] shrink-0 text-[15px] font-medium text-foreground">{f.title}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-text-muted">{f.text}</span>
            {onChange && f.step !== fixed && <Button size="sm" onClick={() => onChange(f.step)}>Change</Button>}
          </li>
        );
      })}
    </ul>
  );
}
