/** The trace events of `keepModelInToolLoop` (ROUT-1075), as `report tool-loop` prints them. */
export interface ToolLoopTraceEntry {
  message: string;
  details?: {
    note?: string;
    reason?: string;
    task?: string;
    model?: string;
    pinned?: string;
    served?: string;
    final?: { model: string }[];
  };
  router?: { id: string; name: string };
}

export function isToolLoopEvent(e: ToolLoopTraceEntry): boolean {
  return e.message === 'router:tool-loop' || (e.message === 'router:result' && e.details?.note === 'tool_loop_model_kept');
}

function outcome(e: ToolLoopTraceEntry): string {
  const d = e.details ?? {};
  if (e.message === 'router:result') return `kept: the step stays on ${d.final?.[0]?.model ?? 'unknown model'}`;
  if (d.note === 'released') {
    if (d.reason === 'no_memory') return 'released: no model remembered (nothing saved, or unused for over 1 hour), routed again';
    if (d.reason === 'not_eligible') return `released: ${d.model} cannot serve (removed, or excluded by privacy, resilience, limits or the price ceiling), routed again`;
    if (d.reason === 'no_anchor') return 'released: the user message that opens the task is missing, nothing is remembered';
  }
  if (d.note === 'fallback') return `fallback: ${d.pinned} failed, ${d.served} answered and keeps the task`;
  if (d.note === 'pinned_failed') {
    if (d.reason === 'budget') return `failed: ${d.pinned} is over its budget`;
    if (d.reason === 'error') return `failed: ${d.pinned} returned an error`;
  }
  // A note or reason this CLI does not know yet: shown as the service sent it.
  return [d.note, d.reason, d.pinned ?? d.model].filter(Boolean).join(' ');
}

/** One line per event. Traces recorded before the fingerprint existed have no task. */
export function toolLoopLine(e: ToolLoopTraceEntry): string {
  const router = e.router?.name ? `[${e.router.name}] ` : '';
  const task = e.details?.task ? `task ${e.details.task}  ` : '';
  return `${router}${task}${outcome(e)}`;
}
