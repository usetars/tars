import type * as pty from 'node-pty';
import type { Draft } from './input-draft';

/**
 * Whether text is left in an agent's field, typed and not sent, for the person whose Stop would lose it (8.49 and 8.50 of
 * design/b/projects.pen). `text`: there is some. `unsure`: a key went by that Tars cannot follow, so there may be. Only
 * that goes to the window, never the text. pty-manager.ts notes it at each change of a field.
 */
export type FieldText = 'text' | 'unsure';

const texts = new WeakMap<pty.IPty, FieldText>();
const listeners = new Set<() => void>();

export function noteFieldText(terminal: pty.IPty, draft: Draft | undefined): void {
  const now: FieldText | undefined = !draft ? undefined : draft.state !== 'known' ? 'unsure' : draft.text ? 'text' : undefined;
  if (texts.get(terminal) === now) return;
  if (now) texts.set(terminal, now);
  else texts.delete(terminal);
  for (const listener of listeners) listener();
}

export const fieldTextIn = (terminal: pty.IPty | undefined): FieldText | undefined => terminal && texts.get(terminal);

/** Be told when a field comes to hold text, no longer does, or is lost track of. Returns the way to stop. */
export function onFieldText(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
