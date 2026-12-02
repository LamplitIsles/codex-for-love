/** Detect cyclic native continuation cursors in constant space. */
export function nativeContinuationGuard(label: string) {
  let checkpoint: string | undefined, interval = 1, sinceCheckpoint = 0;
  return (current: string | null | undefined, next: string | null) => {
    if (next === null) return;
    if (!next || next === current || next === checkpoint) throw new Error(`Incomplete or cyclic native ${label} pagination`);
    if (++sinceCheckpoint === interval) { checkpoint = next; interval *= 2; sinceCheckpoint = 0; }
  };
}
