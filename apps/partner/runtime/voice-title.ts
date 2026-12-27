import { z } from 'zod';

// Reject controls even at the edges, before trimming ordinary whitespace.
export const voiceTitle = z.string()
  .refine(value => !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(value) && value.isWellFormed(), 'Invalid voice title')
  .trim().refine(value => value.length <= 120, 'Voice title exceeds 120 UTF-16 code units');

export function optionalVoiceTitle(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return voiceTitle.safeParse(value).data || undefined;
}
