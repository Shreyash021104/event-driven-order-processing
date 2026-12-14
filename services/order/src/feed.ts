/**
 * Pure helpers for the live saga feed and the dashboard, kept free of
 * Express and Postgres so they can be unit tested on their own.
 *
 * The feed is the saga_log table seen as a stream: every row is one saga
 * transition (order placed, stock reserved, payment failed, compensations
 * sent...). Each row's BIGSERIAL id doubles as the Server-Sent Events id, so
 * a browser that reconnects sends `Last-Event-ID` and gets what it missed.
 */

export interface FeedEntry {
  id: string; // saga_log.id (bigint, kept as a string so it never loses precision)
  orderId: string;
  event: string;
  note: string | null;
  at: string; // ISO timestamp
  status: string; // the order's status when this entry was read (its latest state, usually this step's result)
}

/** One row as node-postgres returns it from the feed queries. */
export interface FeedRow {
  id: string;
  order_id: string;
  event_name: string;
  note: string | null;
  at: Date | string;
  status: string;
}

export function toFeedEntry(row: FeedRow): FeedEntry {
  return {
    id: String(row.id),
    orderId: row.order_id,
    event: row.event_name,
    note: row.note,
    at: row.at instanceof Date ? row.at.toISOString() : new Date(row.at).toISOString(),
    status: row.status,
  };
}

/**
 * Parse a feed cursor (`Last-Event-ID` header or `?after=` query value).
 * Returns "0" for "from the start", the cursor as a decimal string when it is
 * a valid non-negative integer, or null when it is malformed (caller -> 400).
 * Strings are used because saga_log.id is a bigint.
 */
export function parseCursor(raw: unknown): string | null {
  if (raw === undefined || raw === null || raw === "") return "0";
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d{1,18}$/.test(trimmed)) return null;
  return BigInt(trimmed).toString();
}

/** Compare two decimal bigint strings. */
export function cursorMax(a: string, b: string): string {
  return BigInt(a) >= BigInt(b) ? a : b;
}

/**
 * Format one Server-Sent Events frame. Data is JSON, so it has no raw
 * newlines; ids and event names come from our own code, but they are still
 * stripped of CR/LF so nothing can inject a second field into the frame.
 */
export function formatSse(frame: { id?: string; event?: string; data: unknown; retryMs?: number }): string {
  const clean = (s: string) => s.replace(/[\r\n]/g, "");
  let out = "";
  if (frame.retryMs !== undefined) out += `retry: ${Math.max(0, Math.floor(frame.retryMs))}\n`;
  if (frame.id !== undefined) out += `id: ${clean(frame.id)}\n`;
  if (frame.event !== undefined) out += `event: ${clean(frame.event)}\n`;
  out += `data: ${JSON.stringify(frame.data)}\n\n`;
  return out;
}

export interface TimelineStep {
  event: string;
  note: string | null;
  at: string;
  sincePlacedMs: number; // time since the first entry (order placed)
  sincePreviousMs: number; // time since the entry before it
  kind: "forward" | "failure" | "compensation" | "ignored" | "operator";
}

/**
 * Classify a saga_log entry for display, so the dashboard can colour a
 * timeline without re-implementing the saga's rules in the browser.
 */
export function classifyStep(event: string, note: string | null): TimelineStep["kind"] {
  if (event.startsWith("dead_letter.")) return "operator";
  if (note && note.startsWith("late ")) return "ignored";
  if (event === "saga.timeout" || event === "order.cancelled") return "compensation";
  if (event.endsWith(".failed")) {
    // payment.failed / shipping.failed send compensations; stock.failed has nothing to undo.
    return note && note.includes("compensating") ? "compensation" : "failure";
  }
  return "forward";
}

/** Turn an order's saga log into a timeline with per-step durations. */
export function buildTimeline(log: Array<{ event_name: string; note: string | null; at: Date | string }>): TimelineStep[] {
  const times = log.map((l) => new Date(l.at).getTime());
  return log.map((l, i) => ({
    event: l.event_name,
    note: l.note,
    at: new Date(times[i]).toISOString(),
    sincePlacedMs: times[i] - times[0],
    sincePreviousMs: i === 0 ? 0 : times[i] - times[i - 1],
    kind: classifyStep(l.event_name, l.note),
  }));
}

