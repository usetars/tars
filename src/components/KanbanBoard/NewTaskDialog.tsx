'use client';

import { useState } from 'react';
import { ChevronDown, CircleUser } from 'lucide-react';
import { Button, DialogShell, FieldError, Input, Textarea } from '@/components/ui';
import { CloseButton } from '@/components/SidePanel';
import { plainWords } from './board-words';
import { askHermes, troubleTitle } from './hermes-error';
import { ColumnMark } from './TaskParts';
import { ColumnPicker, HolderPicker } from './TaskPickers';

/** The two columns Hermes makes a card in: any other is a move. */
const STARTS = ['triage', 'ready'];
const PICKER = 'h-8 px-2.5 flex items-center gap-1.5 border border-border-accent text-[13px] text-foreground cursor-pointer transition-colors hover:bg-secondary';

/** A new card on the board that is shown (9.33 of design/b/kanban.pen). A refusal stays here, with what was typed. */
export function NewTaskDialog({ board, boardName, profiles, onClose, onMade }: {
  board: string;
  boardName: string;
  profiles: readonly string[];
  onClose: () => void;
  onMade: () => void;
}) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [column, setColumn] = useState(STARTS[0]);
  const [holder, setHolder] = useState('');
  const [making, setMaking] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const make = async () => {
    setMaking(true);
    setRefusal(null);
    const reply = await askHermes(() => window.electronAPI?.hermes?.kanbanCreateTask({
      title: title.trim(), triage: column === 'triage', ...(body.trim() ? { body: body.trim() } : {}), ...(holder ? { assignee: holder } : {}),
    }, board));
    setMaking(false);
    if (reply.ok) onMade();
    else setRefusal(plainWords(reply.trouble.words || troubleTitle(reply.trouble)));
  };
  const close = () => { if (!making) onClose(); };

  return (
    <DialogShell
      onClose={close}
      width={720}
      title="New task"
      subtitle={`Hermes · ${boardName}`}
      headerRight={<CloseButton onClick={close} />}
      footerRight={
        <>
          <Button onClick={close} disabled={making}>Cancel</Button>
          <Button variant="primary" onClick={() => void make()} disabled={!title.trim()} busy={making} busyLabel="Creating">Create task</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Input aria-label="Title" autoFocus className="!text-[20px] font-semibold !px-0" value={title} onChange={e => setTitle(e.target.value)} />
        <Textarea aria-label="Description" rows={3} value={body} onChange={e => setBody(e.target.value)} />
        <div className="flex flex-wrap gap-1.5">
          <ColumnPicker columns={STARTS} value={column} onChoose={setColumn} className={PICKER}>
            <ColumnMark column={column} />{column}<ChevronDown aria-hidden className="w-3 h-3 text-text-muted" />
          </ColumnPicker>
          <HolderPicker profiles={profiles} value={holder} name={holder || 'unassigned'} onChoose={setHolder} className={PICKER}>
            <CircleUser aria-hidden className="w-3.5 h-3.5 text-text-secondary" />{holder || 'unassigned'}<ChevronDown aria-hidden className="w-3 h-3 text-text-muted" />
          </HolderPicker>
        </div>
        {refusal && <div role="alert"><FieldError>{refusal}</FieldError></div>}
      </div>
    </DialogShell>
  );
}
