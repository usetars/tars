'use client';

import HermesBoard from '@/components/KanbanBoard/HermesBoard';

/**
 * Kanban is Hermes's boards, and nothing else: Hermes owns the task harness, so there is no other board to choose (the
 * local one was removed on 2026-10-06, #332). Agents reach the same cards through /api/kanban.
 */
export default function KanbanPage() {
  return <HermesBoard />;
}
