/** A native item cannot be projected without verified source metadata. */
export class HistoryProjectionMismatch extends Error {}

/** A transient locator within one already-read native item page. */
export type NativeProjectionRow = { ordinal: number; messageId: string; turnId: string; itemId: string };
