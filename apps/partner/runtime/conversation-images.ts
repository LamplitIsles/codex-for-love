import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';

export type ConversationImageOrigin = 'human' | 'agent' | 'historical';
export type ConversationImage = { id: string; filename: string; path: string; mediaType: string; created: number; origin: ConversationImageOrigin; available: boolean };

const CURSOR_BYTES = 40;
const CURSOR_TOKEN = /^[A-Za-z0-9_-]{54}$/u;
const IMAGE_ID = /^[a-f0-9]{64}$/u;

export function cursorFor(image: Pick<ConversationImage, 'created' | 'id'>): string {
  if (!Number.isSafeInteger(image.created) || image.created < 0 || !IMAGE_ID.test(image.id)) throw new Error('Invalid conversation image cursor data');
  const value = Buffer.alloc(CURSOR_BYTES);
  value.writeBigUInt64BE(BigInt(image.created));
  Buffer.from(image.id, 'hex').copy(value, 8);
  return value.toString('base64url');
}
export function readCursor(cursor?: string): [number, string] | undefined {
  if (!cursor) return undefined;
  if (!CURSOR_TOKEN.test(cursor)) return undefined;
  try {
    const value = Buffer.from(cursor, 'base64url');
    if (value.length !== CURSOR_BYTES) return undefined;
    const created = Number(value.readBigUInt64BE());
    if (!Number.isSafeInteger(created)) return undefined;
    return [created, value.subarray(8).toString('hex')];
  } catch { return undefined; }
}
export function conversationImageId(origin: ConversationImageOrigin, source: string): string { return createHash('sha256').update(`${origin}:${source}`).digest('hex'); }
export async function withAvailability(images: readonly ConversationImage[]): Promise<ConversationImage[]> {
  return Promise.all(images.map(async (image) => {
    try { const info = await stat(image.path); return { ...image, available: info.isFile() }; }
    catch { return { ...image, available: false }; }
  }));
}
