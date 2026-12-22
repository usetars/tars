'use client';

import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ComponentType } from 'react';
import Link from 'next/link';
import { CornerDownLeft, FileSearch, Forward, Pencil, SquareTerminal, Wrench } from 'lucide-react';
import { LimitBlock } from '@/components/NewShell/ChatPage';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { RichText } from '@/components/Overseer/RichText';
import { AgentMark, StatusSquare } from '@/components/ui';
import { forgetSentOutcome, sendComposer, useChatComposer, writeComposer } from '@/hooks/useChatComposer';
import { useChatFeed } from '@/hooks/useChatFeed';
import { didOf, type ChatPart, type Did } from '@/lib/chat-did';
import { stripOf } from '@/lib/chat-send';
import { stateOf } from '@/lib/project-counts';
import { agentSays } from '@/lib/home';
import { agentLine } from '@/lib/sidebar-rows';
import type { AgentStatus, ChatItem, ChatView } from '@/types/electron';

/** How near its end the conversation still follows what arrives. */
const FOLLOW_PX = 24;
const FIELD_LINES_PX = 140;

const DID: Record<Did, ComponentType<{ className?: string }>> = { read: FileSearch, changed: Pencil, ran: SquareTerminal, asked: Forward, other: Wrench };
const capital = (word: string) => word[0].toUpperCase() + word.slice(1);

function Said({ item }: { item: ChatItem }) {
  switch (item.kind) {
    case 'user':
      return <p className="self-end max-w-[380px] px-[13px] py-[9px] bg-secondary text-[13.5px] leading-[1.5] text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</p>;
    case 'text':
      return <div className="text-[14px] leading-[1.55] text-foreground [overflow-wrap:anywhere]"><RichText text={item.text} /></div>;
    case 'message':
      return (
        <div className="border border-border bg-secondary px-3.5 py-[11px] flex flex-col gap-1.5">
          <span className="truncate text-[13.5px] font-semibold text-foreground">{item.from ?? 'An agent'}</span>
          <div className="text-[13px] leading-[1.45] text-text-secondary [overflow-wrap:anywhere]"><RichText text={item.text} /></div>
        </div>
      );
    case 'divider':
      return <p className="font-mono text-[11.5px] text-text-muted">{item.text === 'session' ? 'new session' : item.text}</p>;
    default:
      return <p className="text-[12.5px] leading-[1.45] text-text-muted [overflow-wrap:anywhere]">{item.text.replace(/^\[Tars\]\s*/, '')}</p>;
  }
}

function Part({ part }: { part: ChatPart }) {
  if ('item' in part) return <Said item={part.item} />;
  const Glyph = DID[part.did];
  return (
    <p title={part.whole} className="flex items-center gap-2 min-w-0 text-[12.5px] leading-[1.45] text-text-secondary">
      <Glyph aria-hidden className="w-[13px] h-[13px] shrink-0 text-text-muted" />
      <span className="min-w-0 truncate">{part.text}</span>
    </p>
  );
}

/** The field of 9b: words on a line, orange while they are written. Enter sends, Shift and Enter goes to the next line. */
function Field({ value, name, disabled, canSend, onChange, onSend }: { value: string; name: string; disabled: boolean; canSend: boolean; onChange: (value: string) => void; onSend: () => void }) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, FIELD_LINES_PX)}px`;
  }, [value]);
  return (
    <div className="flex items-end gap-2 pt-1.5 pb-2 border-b border-field focus-within:border-primary transition-colors">
      <textarea
        ref={field}
        rows={1}
        aria-label={`Write to ${name}`}
        placeholder={`Write to ${name}`}
        value={value}
        disabled={disabled}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          // Not while an input method is composing: its Enter picks a candidate.
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (canSend) onSend();
        }}
        className="flex-1 min-w-0 resize-none bg-transparent text-[16px] leading-[1.45] text-foreground placeholder:text-text-muted outline-none disabled:opacity-40"
      />
      <button type="button" aria-label="Send" disabled={!canSend} onClick={onSend} className="shrink-0 w-6 h-6 flex items-center justify-center text-text-muted enabled:hover:text-foreground disabled:cursor-default">
        <CornerDownLeft aria-hidden className="w-[18px] h-[18px]" />
      </button>
    </div>
  );
}

/**
 * The orchestrator of the project on Home, and the conversation with it, its chat Main's (5.01 of
 * design/b/shell-home.pen). The words go through chat:send, as the chat's page sends them, and the two share one draft.
 */
export function HomeFocus({ chat, lead, chats }: { chat: ChatView; lead: AgentStatus | null; chats: ChatView[] }) {
  const { feed, problem } = useChatFeed(chat.id);
  const { text, sending, outcome, nameProblem } = useChatComposer(chat.id);
  const record = feed.chat ?? chat;
  const name = lead?.name ?? record.runner?.name ?? 'the orchestrator';
  const working = lead?.status === 'running';
  const launching = !(record.runner?.live ?? false);
  useEffect(() => {
    if (working) forgetSentOutcome(chat.id);
  }, [working, chat.id]);
  const strip = stripOf({ outcome, sending, launching, working });
  const send = () => void sendComposer(chat.id, { nameIt: record.titleSource === 'auto' });

  // At its end the conversation follows what arrives; read further up, it stays.
  const scroller = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [feed.items]);

  const state = lead ? stateOf(lead) : null;
  const href = `/chats?chat=${encodeURIComponent(chat.id)}`;
  // Why it does not work is said above the field: an error, a stop, a wake refused.
  const down = lead && state && ['error', 'stopped', 'asleep', 'waking'].includes(state) ? agentSays(lead, new Date()) : null;
  const settings = lead ? [lead.effort && capital(lead.effort), capital(lead.permissionMode ?? (lead.skipPermissions ? 'auto' : 'normal'))].filter(Boolean) : [];

  return (
    <section aria-label={`Chat with ${name}`} data-home-focus className="min-h-0 flex flex-col bg-card">
      <header className="shrink-0 h-11 px-4 flex items-center gap-2.5 min-w-0">
        <AgentMark name={lead?.name || name} orchestrator />
        <Link href={href} className="min-w-0 shrink-[2] truncate text-[14.5px] font-medium text-foreground hover:underline">{name}</Link>
        {lead && <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-text-muted">{agentLine(lead)}</span>}
        {state && <StateMark state={state} />}
      </header>
      <div ref={scroller} role="log" aria-label="Conversation" onScroll={() => {
        const el = scroller.current;
        if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight < FOLLOW_PX;
      }} className="flex-1 min-h-0 overflow-y-auto px-5 pt-4 pb-3 flex flex-col gap-[11px]">
        {feed.hasEarlier && <Link href={href} className="self-start text-[12.5px] text-text-muted hover:text-foreground hover:underline">Earlier</Link>}
        {didOf(feed.items).map(part => <Part key={'item' in part ? part.item.id : part.id} part={part} />)}
        {problem && <p role="alert" className="text-[12.5px] text-status-waiting">{problem}</p>}
      </div>
      <div className="shrink-0 px-5 pb-4 flex flex-col gap-1.5">
        {outcome?.kind === 'limit' && <LimitBlock outcome={outcome} chats={chats} />}
        {nameProblem && <p role="alert" className="text-[12.5px] text-status-waiting">{nameProblem}</p>}
        {(strip ?? down) && (
          <p role="status" className="flex items-start gap-2 text-[12.5px] leading-[1.45] text-text-secondary">
            <StatusSquare tone={strip?.tone ?? (state === 'error' ? 'error' : 'idle')} hollow={strip ? strip.hollow : state !== 'error'} className="mt-[5px]" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{strip?.text ?? down}</span>
          </p>
        )}
        <Field value={text} name={name} disabled={sending && launching} canSend={!sending && text.trim().length > 0} onChange={value => writeComposer(chat.id, value)} onSend={send} />
        {settings.length > 0 && (
          <p className="h-8 flex items-center justify-end gap-4 text-[14px] text-text-muted">{settings.map(word => <span key={word}>{word}</span>)}</p>
        )}
      </div>
    </section>
  );
}
