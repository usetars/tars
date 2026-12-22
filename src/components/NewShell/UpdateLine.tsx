import type { ComponentType, HTMLAttributes } from 'react';
import { ArrowDownToLine, CircleCheck, CircleX, RotateCw } from 'lucide-react';
import { Button, useNameTip } from '@/components/ui';
import { restartIntoUpdate, startUpdate, useUpdateFlow } from '@/hooks/useUpdateFlow';

const TINT = 'bg-accent-dim text-accent-ink';
const BOX = 'bg-card border border-border text-foreground';

/** The line on the folded sidebar: its icon, its words in a tip. A press unfolds the sidebar, where its buttons are. */
function UpdateIcon({ icon: Glyph, words, className, onClick }: { icon: ComponentType<{ className?: string }>; words: string; className: string; onClick: () => void }) {
  const { control, tip } = useNameTip<HTMLButtonElement, HTMLAttributes<HTMLButtonElement>>({ onClick }, words, undefined, true);
  return (
    <>
      <button type="button" className={`shrink-0 self-center w-9 h-9 my-2 flex items-center justify-center ${className}`} {...control}>
        <Glyph aria-hidden className="w-[18px] h-[18px]" />
      </button>
      {tip}
    </>
  );
}

/**
 * The update, one line of the sidebar and no window (frames 4.10 to 4.14 and 4.59 of design/b/shell-home.pen): a click
 * starts it, then the line says where it is. Nothing while there is none.
 */
export function UpdateLine({ folded, onUnfold }: { folded: boolean; onUnfold: () => void }) {
  const flow = useUpdateFlow(s => s.flow);
  if (!flow) return null;
  const { at, version, percent, reason } = flow;
  const tint = at === 'available' || at === 'downloading';
  const [Glyph, tone, words] = {
    available: [ArrowDownToLine, '', `Update to ${version}`],
    downloading: [ArrowDownToLine, '', `Downloading ${version}`],
    stopped: [CircleX, 'text-danger', `Stopped at ${percent} %`],
    ready: [CircleCheck, 'text-success', `${version} is ready`],
    restarting: [RotateCw, 'text-text-secondary', `Restarting into ${version}`],
    refused: [CircleX, 'text-danger', `Restart into ${version} failed`],
  }[at] as [typeof CircleX, string, string];
  if (folded) return <UpdateIcon icon={Glyph} words={words} className={tint ? TINT : `${BOX} ${tone}`} onClick={onUnfold} />;
  const why = at === 'stopped' ? reason : at === 'refused' ? 'Tars could not replace itself · agents and chats stay' : undefined;
  const head = (
    <>
      <Glyph aria-hidden className={`w-[15px] h-[15px] shrink-0 ${tone}`} />
      <span title={words} className="flex-1 min-w-0 truncate text-left text-[14px] font-medium">{words}</span>
    </>
  );
  const retry = <Button size="sm" className="shrink-0" onClick={at === 'refused' ? restartIntoUpdate : startUpdate}>Retry</Button>;

  return (
    <section
      aria-label="Update"
      aria-live="polite"
      data-sidebar-update={at}
      className={`shrink-0 transition-colors motion-safe:animate-[fade-in_160ms_ease-out] ${tint ? TINT : BOX}`}
    >
      {at === 'available' ? (
        <button type="button" onClick={startUpdate} className="w-full h-10 px-3 flex items-center gap-2">{head}</button>
      ) : (
        <div className="px-3 py-1 flex flex-col gap-1">
          <div className="min-h-8 flex items-center gap-2">
            {head}
            {at === 'downloading' && <span aria-hidden className="shrink-0 font-mono text-[12px]">{percent} %</span>}
            {at === 'ready' && <Button size="sm" className="shrink-0" onClick={restartIntoUpdate}>Restart</Button>}
            {at === 'stopped' && retry}
          </div>
          {at === 'downloading' && (
            <div role="progressbar" aria-label={words} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="mb-0.5 h-0.5 bg-border">
              <div className="h-full bg-accent-ink motion-safe:transition-[width] motion-safe:duration-300 motion-safe:ease-linear" style={{ width: `${percent}%` }} />
            </div>
          )}
          {why && <p className="pl-[23px] pb-0.5 text-[11.5px] text-text-muted [overflow-wrap:anywhere]">{why}</p>}
          {/* Under its reason: beside these words it would cut the one that says it failed. */}
          {at === 'refused' && <div className="pl-[23px] py-1 flex">{retry}</div>}
        </div>
      )}
    </section>
  );
}
