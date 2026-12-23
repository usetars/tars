'use client';

import { CircleX, Download, RotateCcw } from 'lucide-react';
import { Button, LoadingState, StatusBadge, StatusSquare } from '@/components/ui';
import { useDictationModels } from '@/hooks/useDictationModels';
import { modelFacts, modelRow, type DictationModelView, type ModelAction, type ModelRow } from '@/lib/dictation';
import { GroupCaption, StateBlock } from './IntegrationParts';
import { SettingsRow } from './SettingsRow';

const WORDS: Record<ModelAction, string> = {
  download: 'Download', resume: 'Resume', retry: 'Retry', cancel: 'Cancel', repair: 'Repair', remove: 'Remove',
};

function StateWord({ row }: { row: ModelRow }) {
  // At work, the frames write the state in the accent's ink, which no tone of the shared badge has.
  if (row.tone === 'busy') {
    return (
      <span data-model-state className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-accent-ink">
        <span className="w-[7px] h-[7px] shrink-0 bg-accent-ink" />
        {row.word}
      </span>
    );
  }
  return (
    <span data-model-state>
      <StatusBadge tone={row.tone}><StatusSquare tone={row.tone} />{row.word}</StatusBadge>
    </span>
  );
}

function ModelLine({ model, refusal, asked, onAct }: {
  model: DictationModelView;
  refusal?: string;
  asked: boolean;
  onAct: (action: ModelAction) => void;
}) {
  const row = modelRow(model.state);
  const here = model.state.kind === 'installed' || model.state.kind === 'damaged';
  const reason = refusal ?? row.reason;
  return (
    <div data-dictation-model={model.id}>
      <SettingsRow
        list
        label={<span className={here ? undefined : 'text-text-secondary'}>{model.name}</span>}
        description={
          <span className="flex flex-col gap-1 font-mono text-[12px]">
            <span data-model-facts title={model.attribution}>{modelFacts(model)}</span>
            {row.progress && (
              <span className="flex items-center gap-2.5 text-[11.5px] text-text-secondary">
                <span role="progressbar" aria-label={model.name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={row.progress.percent} className="block w-60 min-w-0 h-1 bg-secondary">
                  <span className="block h-1 bg-primary" style={{ width: `${row.progress.percent}%` }} />
                </span>
                <span data-model-progress className="shrink-0">{row.progress.text}</span>
              </span>
            )}
          </span>
        }
        control={
          <div className="flex items-center justify-end flex-wrap gap-x-4 gap-y-2">
            {row.word && <StateWord row={row} />}
            {row.actions.length > 0 && (
              <div className="flex items-center gap-2">
                {row.actions.map((action, i) => (
                  <Button key={i} size="sm" variant={action === 'retry' ? 'primary' : 'secondary'} busy={asked} aria-label={`${WORDS[action]} ${model.name}`} onClick={() => onAct(action)}>
                    {action === 'download' && <Download className="w-3.5 h-3.5" aria-hidden />}
                    {action === 'retry' && <RotateCcw className="w-3.5 h-3.5" aria-hidden />}
                    {WORDS[action]}
                  </Button>
                ))}
              </div>
            )}
          </div>
        }
      />
      {reason && <StateBlock tone="error" title={reason} />}
    </div>
  );
}

/**
 * Settings, Integrations, Dictation: the built-in models, each on a row with its size and licence, and the one or two
 * things its state allows (`B · Settings · Integrations · Dictation` of design/modern-a.pen).
 */
export const DictationSection = () => {
  const { models, error, refusals, asked, act, read } = useDictationModels();

  if (!models && error) {
    return (
      <div role="alert" title={error} className="py-3.5 flex items-center gap-3 border-t border-border">
        <CircleX className="w-4 h-4 shrink-0 text-danger" aria-hidden />
        <p className="min-w-0 flex-1 text-[15px] leading-[1.45] text-foreground">Could not read the dictation models</p>
        <Button size="sm" variant="primary" onClick={() => { void read(); }}>
          <RotateCcw className="w-3.5 h-3.5" aria-hidden />
          Try again
        </Button>
      </div>
    );
  }
  if (!models) return <LoadingState loading what="Loading the dictation models" />;
  return (
    <>
      <GroupCaption>Built-in models</GroupCaption>
      {models.map(model => (
        <ModelLine key={model.id} model={model} refusal={refusals[model.id]} asked={!!asked[model.id]} onAct={action => { void act(model, action); }} />
      ))}
    </>
  );
};
