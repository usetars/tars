import type { ChatItem } from '@/types/electron';

/**
 * A conversation's items with its tool calls said as what they did: `Read 3 files`, `Changed Inbox.tsx`, `Ran npm test`,
 * `Asked Frontend`. Reads, and changes, that follow each other are one line. Everything else is kept as it came. Its
 * failures are listed, and pinned, in __tests__/lib/chat-did.test.ts.
 */
export type Did = 'read' | 'changed' | 'ran' | 'asked' | 'other';
export type ChatPart = { item: ChatItem } | { id: string; did: Did; text: string; whole: string };

const FILES: Record<string, 'read' | 'changed'> = { Read: 'read', Write: 'changed', Edit: 'changed', MultiEdit: 'changed', NotebookEdit: 'changed' };
const VERB = { read: 'Read', changed: 'Changed' } as const;
const nameOf = (file: string) => file.split(/[\\/]+/).filter(Boolean).pop() ?? file;

function sayTool(text: string): { did: Did; text: string } {
  const to = /^(delegate_task|start_agent|send_message) -> (.+)$/.exec(text);
  if (to) return { did: 'asked', text: `${to[1] === 'send_message' ? 'Wrote to' : 'Asked'} ${to[2]}` };
  const call = /^(Bash|Grep|Glob): (.+)$/.exec(text);
  if (call) return call[1] === 'Bash' ? { did: 'ran', text: `Ran ${call[2]}` } : { did: 'read', text: `Searched ${call[2]}` };
  return { did: 'other', text };
}

type Run = { did: 'read' | 'changed'; files: Set<string>; at: number };

export function didOf(items: readonly ChatItem[]): ChatPart[] {
  const parts: ChatPart[] = [];
  let run = null as Run | null;
  for (const item of items) {
    const [, tool, file] = (item.kind === 'tool' && /^(\w+) (.+)$/.exec(item.text)) || [];
    const did = tool ? FILES[tool] : undefined;
    if (did && file) {
      if (run?.did !== did) {
        run = { did, files: new Set(), at: parts.length };
        parts.push({ id: item.id, did, text: '', whole: '' });
      }
      run.files.add(file);
      const files = [...run.files];
      const first = parts[run.at] as Extract<ChatPart, { did: Did }>;
      parts[run.at] = { ...first, text: `${VERB[did]} ${files.length === 1 ? nameOf(files[0]) : `${files.length} files`}`, whole: files.join('\n') };
      continue;
    }
    run = null;
    parts.push(item.kind === 'tool' ? { id: item.id, ...sayTool(item.text), whole: item.text } : { item });
  }
  return parts;
}
