'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { dictationApi, type DictationApi, type DictationModelState, type DictationModelView, type ModelAction } from '@/lib/dictation';
import { ipcReason } from '@/lib/ipc-error';

const without = <T,>(all: Record<string, T>, id: string): Record<string, T> => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id));

/** What the engine answers to an action, as the reason it was refused, or null. */
async function ask(api: DictationApi, model: DictationModelView, action: ModelAction): Promise<string | null> {
  switch (action) {
    case 'repair': {
      const answer = await api.repair(model.id);
      return answer.ok ? null : answer.reason;
    }
    case 'cancel':
      // Refused: there was nothing left to stop. The list, read again, says what there is.
      await api.cancel(model.id);
      return null;
    case 'remove':
      return (await api.remove(model.id)).ok ? null : `Tars could not remove ${model.name}`;
    default: {
      const answer = await api.download(model.id);
      return answer.ok ? null : answer.reason;
    }
  }
}

/**
 * The built-in dictation models, each at the state the engine last said, and what was asked of them.
 *
 * A state the engine says while the list is being read is newer than the list. An answer is kept only while nothing else
 * was asked of its model since: the download that Cancel stopped answers after it, and is no refusal to show.
 */
export function useDictationModels() {
  const [models, setModels] = useState<DictationModelView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The engine's no to the last action on a model, by the model's id. */
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  /** The models an action was just asked of, until the engine says something of them. */
  const [asked, setAsked] = useState<Record<string, true>>({});
  const said = useRef(new Map<string, DictationModelState>());
  const turns = useRef(new Map<string, number>());

  const read = useCallback(async () => {
    const api = dictationApi();
    if (!api) return;
    said.current.clear();
    try {
      const list = await api.catalog();
      for (const m of list) if (!said.current.has(m.id)) said.current.set(m.id, m.state);
      setModels(list.map(m => ({ ...m, state: said.current.get(m.id) ?? m.state })));
      setError(null);
    } catch (thrown) {
      setError(ipcReason(thrown, 'the engine did not answer'));
    }
  }, []);

  useEffect(() => {
    const stop = dictationApi()?.onState(({ id, state }) => {
      const moved = said.current.get(id)?.kind !== state.kind;
      said.current.set(id, state);
      setModels(list => list && list.map(m => (m.id === id ? { ...m, state } : m)));
      setAsked(all => (id in all ? without(all, id) : all));
      // Another state: what was refused before it may not be any more ("One model downloads at a time").
      if (moved) setRefusals(all => (Object.keys(all).length ? {} : all));
    });
    void read();
    return stop;
  }, [read]);

  const act = useCallback(async (model: DictationModelView, action: ModelAction) => {
    const api = dictationApi();
    if (!api) return;
    const { id } = model;
    const turn = (turns.current.get(id) ?? 0) + 1;
    turns.current.set(id, turn);
    setAsked(all => ({ ...all, [id]: true }));
    setRefusals(all => without(all, id));
    const refusal = await ask(api, model, action).catch((thrown: unknown) => ipcReason(thrown, 'The engine did not answer'));
    if (action === 'cancel' || action === 'remove') await read();
    if (turns.current.get(id) !== turn) return;
    setAsked(all => without(all, id));
    if (refusal) setRefusals(all => ({ ...all, [id]: refusal }));
  }, [read]);

  return { models, error, refusals, asked, act, read };
}
