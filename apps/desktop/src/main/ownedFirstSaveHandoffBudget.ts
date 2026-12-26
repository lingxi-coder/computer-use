export const OWNED_FIRST_SAVE_HANDOFF_BUDGET_MS = 4_000;
export const OWNED_FIRST_SAVE_HANDOFF_CLEANUP_RESERVE_MS = 500;

export function ownedFirstSaveHandoffDeadline(nowMs: number): number {
  if (!Number.isFinite(nowMs) || nowMs < 0) throw new Error('first-save handoff clock is invalid');
  return nowMs + OWNED_FIRST_SAVE_HANDOFF_BUDGET_MS;
}

export function ownedFirstSaveHandoffRemainingMs(deadlineMs: number, nowMs: number): number {
  if (!Number.isFinite(deadlineMs) || !Number.isFinite(nowMs) || deadlineMs < 0 || nowMs < 0) {
    throw new Error('first-save handoff deadline is invalid');
  }
  return Math.max(0, Math.floor(deadlineMs - nowMs));
}

export function ownedFirstSaveHandoffTimeoutMs(
  deadlineMs: number,
  nowMs: number,
  maximumMs: number,
  signal?: AbortSignal,
): number {
  if (!Number.isSafeInteger(maximumMs) || maximumMs < 1) throw new Error('first-save handoff step timeout is invalid');
  if (signal?.aborted) throw new Error('first-save handoff was cancelled');
  const remaining = ownedFirstSaveHandoffRemainingMs(deadlineMs, nowMs);
  if (remaining < 1) throw new Error('first-save handoff deadline expired');
  return Math.min(maximumMs, remaining);
}

export function checkpointOwnedFirstSaveHandoff(
  deadlineMs: number,
  nowMs: number,
  signal?: AbortSignal,
): void {
  if (signal?.aborted) throw new Error('first-save handoff was cancelled');
  if (ownedFirstSaveHandoffRemainingMs(deadlineMs, nowMs) < 1) {
    throw new Error('first-save handoff deadline expired');
  }
}
