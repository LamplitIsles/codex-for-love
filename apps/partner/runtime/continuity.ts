/** Lifecycle states intentionally contain no checkpoint, prompt, or summary text. */
export type CompactionLifecycleStatus = "running" | "complete" | "failed";

export interface CompactionLifecycleState {
  readonly compactionId: string;
  readonly nativeId?: string;
  readonly status: CompactionLifecycleStatus;
  readonly startSeq: number;
  readonly startedAt: number;
  readonly endSeq?: number;
  readonly endedAt?: number;
}

/** Official telemetry may be temporarily unknown; zero is a real observation. */
export type ContextObservation = { activeTokens: number | null; windowTokens: number | null };
/** Project the current in-process compaction lifecycle. */
export function projectContinuity(latest?: CompactionLifecycleState) {
  return { lifecycle: { lifecycles: latest ? [latest] : [], latest } };
}
