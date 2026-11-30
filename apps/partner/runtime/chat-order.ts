import { generateNKeysBetween } from 'fractional-indexing';

/** Allocate a contiguous native range using persisted sources on either side. */
export function assignChatWindow(sourceIds: readonly string[], published: ReadonlyMap<string, string>, boundary: { before?: string; after?: string } = {}): Map<string, string> {
  const sorted = [...published].sort((a, b) => a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  for (let i = 1; i < sorted.length; i++) if (sorted[i - 1]![1] === sorted[i]![1]) throw new Error('Published chat order changed');
  const ids = [...(boundary.before ? [boundary.before] : []), ...sourceIds, ...(boundary.after ? [boundary.after] : [])];
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate chat source');
  if ((boundary.before && !published.has(boundary.before)) || (boundary.after && !published.has(boundary.after))) throw new Error('Chat order boundary unavailable');
  const known = ids.flatMap(id => published.has(id) ? [published.get(id)!] : []);
  if (!known.length && sorted.length) throw new Error('Chat order boundary unavailable');
  for (let i = 1; i < known.length; i++) if (known[i - 1]! >= known[i]!) throw new Error('Published chat order changed');
  const result = new Map<string, string>();
  let previous: string | null = null;
  for (let i = 0; i < ids.length;) {
    const key = published.get(ids[i]!);
    if (key) { result.set(ids[i]!, key); previous = key; i++; continue; }
    let end = i + 1;
    while (end < ids.length && !published.has(ids[end]!)) end++;
    const next = end < ids.length ? published.get(ids[end]!)! : null;
    let lower = previous, upper = next;
    if (previous === null && next !== null) {
      lower = sorted.filter(([, value]) => value < next).at(-1)?.[1] ?? null;
    } else if (previous !== null) {
      const prior = previous;
      const neighbor = sorted.find(([, value]) => value > prior)?.[1];
      if (neighbor && (upper === null || neighbor < upper)) upper = neighbor;
    }
    const generated = generateNKeysBetween(lower, upper, end - i);
    for (let j = i; j < end; j++) result.set(ids[j]!, generated[j - i]!);
    previous = generated.at(-1)!; i = end;
  }
  return new Map(sourceIds.map(id => [id, result.get(id)!]));
}
