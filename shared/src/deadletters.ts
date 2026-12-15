import type { Channel, ConfirmChannel, GetMessage } from "amqplib";
import { deadLetterQueueOf, openChannel, openConfirmChannel } from "./bus.js";

/**
 * Dead-letter queue (DLQ) operator tools: see what failed, why, and either
 * replay it to the service that failed or discard it.
 *
 * Every service queue has a `<queue>.dead` partner (see bus.ts). RabbitMQ has
 * no "list messages" call, so inspection uses basic.get without acking and
 * then closes the channel, which puts every fetched message back. This is
 * the same thing the RabbitMQ management UI does for "Get messages" with
 * "Nack message requeue true". Fetched messages are briefly invisible to
 * another inspector running at the same moment, so operations in one process
 * are serialized.
 */

/** Every queue a service in this system consumes from. Requests naming any other queue are refused. */
export const SERVICE_QUEUES = ["order-saga", "inventory", "payment", "shipping", "notification", "tracking"] as const;
export type ServiceQueue = (typeof SERVICE_QUEUES)[number];

export const isServiceQueue = (q: unknown): q is ServiceQueue =>
  typeof q === "string" && (SERVICE_QUEUES as readonly string[]).includes(q);

/** Most messages one request will look at. Keeps a huge DLQ from exhausting memory. */
export const MAX_SCAN = 500;
const MAX_BODY_CHARS = 4000;

export interface DeadLetterSummary {
  queue: ServiceQueue;
  deadLetterQueue: string;
  /** Messages waiting in the DLQ, or null when the queue does not exist yet (service never started). */
  count: number | null;
}

export interface DeadLetter {
  messageId: string;
  eventName: string | null;
  orderId: string | null;
  routingKey: string;
  reason: string;
  attempts: number;
  deadAt: string | null;
  replayCount: number;
  sizeBytes: number;
  /** The parsed event, or null when the body is not JSON. */
  event: unknown;
  /** Raw body text, cut to 4000 characters. Always text: never render it as HTML. */
  body: string;
}

/** Which event and order a message that was replayed or discarded belonged to. */
export interface AffectedMessage {
  messageId: string;
  eventName: string | null;
  orderId: string | null;
}

export interface ReplayResult {
  replayed: string[];
  notFound: string[];
  messages: AffectedMessage[];
}

export interface DiscardResult {
  discarded: string[];
  notFound: string[];
  messages: AffectedMessage[];
}

function affected(chosen: GetMessage[]): AffectedMessage[] {
  const seen = new Map<string, AffectedMessage>();
  for (const m of chosen) {
    const d = describeDeadLetter(m);
    if (!seen.has(d.messageId)) seen.set(d.messageId, { messageId: d.messageId, eventName: d.eventName, orderId: d.orderId });
  }
  return [...seen.values()];
}

/** Turn a fetched AMQP message into what the API returns. Pure; exported for tests. */
export function describeDeadLetter(msg: Pick<GetMessage, "content" | "fields" | "properties">): DeadLetter {
  const headers = (msg.properties.headers ?? {}) as Record<string, unknown>;
  const text = msg.content.toString("utf8");
  let event: unknown = null;
  try {
    event = JSON.parse(text);
  } catch {
    event = null;
  }
  const ev = event && typeof event === "object" ? (event as Record<string, unknown>) : null;
  // Messages parked by older versions came through RabbitMQ's dead-letter
  // exchange and carry an x-death header instead of our x-dead-* headers.
  const xDeath = Array.isArray(headers["x-death"]) ? (headers["x-death"] as Array<Record<string, unknown>>)[0] : undefined;
  const deadAt = headers["x-dead-at"] ?? (xDeath?.time instanceof Date ? xDeath.time.toISOString() : null);
  return {
    messageId: String(msg.properties.messageId ?? ev?.id ?? "unknown"),
    eventName: typeof ev?.name === "string" ? ev.name : null,
    orderId: typeof ev?.orderId === "string" ? ev.orderId : null,
    routingKey: String(headers["x-routing-key"] ?? xDeath?.["routing-keys"]?.toString() ?? msg.fields.routingKey),
    reason: String(headers["x-dead-reason"] ?? (xDeath ? `rejected (${String(xDeath.reason ?? "unknown")})` : "unknown")),
    attempts: Number(headers["x-attempt"] ?? 1) || 1,
    deadAt: deadAt === null ? null : String(deadAt),
    replayCount: Number(headers["x-replayed"] ?? 0) || 0,
    sizeBytes: msg.content.length,
    event,
    body: text.length > MAX_BODY_CHARS ? text.slice(0, MAX_BODY_CHARS) + "..." : text,
  };
}

/** Headers for a replayed copy: a fresh retry budget, and a replay counter the handler can see. */
export function replayHeaders(headers: Record<string, unknown> | undefined, at: Date): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(headers ?? {}) };
  for (const k of ["x-dead-reason", "x-dead-at", "x-dead-queue", "x-death", "x-first-death-exchange", "x-first-death-queue", "x-first-death-reason"]) {
    delete next[k];
  }
  next["x-attempt"] = 1;
  next["x-replayed"] = (Number(headers?.["x-replayed"] ?? 0) || 0) + 1;
  next["x-replayed-at"] = at.toISOString();
  return next;
}

export class DeadLetterOps {
  private chain: Promise<unknown> = Promise.resolve();

  /** Run operations one at a time so two requests never hide messages from each other. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** How many messages wait in each service's DLQ. */
  summary(): Promise<DeadLetterSummary[]> {
    return this.serial(async () => {
      const out: DeadLetterSummary[] = [];
      for (const queue of SERVICE_QUEUES) {
        const dlq = deadLetterQueueOf(queue);
        // checkQueue on a missing queue closes the channel (404), so use one per queue.
        const ch = await openChannel();
        ch.on("error", () => {});
        try {
          const info = await ch.checkQueue(dlq);
          out.push({ queue, deadLetterQueue: dlq, count: info.messageCount });
        } catch {
          out.push({ queue, deadLetterQueue: dlq, count: null });
        } finally {
          await ch.close().catch(() => {});
        }
      }
      return out;
    });
  }

  /** Look at up to `limit` messages without removing them. */
  peek(queue: ServiceQueue, limit: number): Promise<{ count: number; messages: DeadLetter[] }> {
    return this.serial(() =>
      this.withFetched(queue, limit, async (_ch, fetched, count) => ({
        count,
        messages: fetched.map(describeDeadLetter),
      }))
    );
  }

  /**
   * Send the chosen messages (or all, up to MAX_SCAN) back to the queue of
   * the service that failed them, with a fresh retry budget. The dead copy is
   * acked only after the broker confirms the replayed copy, so a crash can
   * duplicate a message but never lose one.
   */
  replay(queue: ServiceQueue, messageIds: string[] | "all"): Promise<ReplayResult> {
    return this.serial(async () => {
      const ch = await openConfirmChannel();
      ch.on("error", () => {});
      try {
        const fetched = await fetchAll(ch, deadLetterQueueOf(queue), MAX_SCAN);
        const wanted = messageIds === "all" ? null : new Set(messageIds);
        const chosen = fetched.filter((m) => wanted === null || wanted.has(String(m.properties.messageId)));
        const at = new Date();
        for (const m of chosen) {
          ch.sendToQueue(queue, m.content, {
            persistent: true,
            messageId: m.properties.messageId,
            contentType: m.properties.contentType ?? "application/json",
            headers: replayHeaders(m.properties.headers, at),
          });
        }
        await ch.waitForConfirms();
        for (const m of chosen) ch.ack(m);
        const replayed = [...new Set(chosen.map((m) => String(m.properties.messageId)))];
        return {
          replayed,
          notFound: wanted ? [...wanted].filter((id) => !replayed.includes(id)) : [],
          messages: affected(chosen),
        };
      } finally {
        // Closing the channel puts every message we fetched but did not ack back in the DLQ.
        await ch.close().catch(() => {});
      }
    });
  }

  /** Permanently drop the chosen messages from the DLQ. */
  discard(queue: ServiceQueue, messageIds: string[]): Promise<DiscardResult> {
    return this.serial(() =>
      this.withFetched(queue, MAX_SCAN, async (ch, fetched) => {
        const wanted = new Set(messageIds);
        const chosen = fetched.filter((m) => wanted.has(String(m.properties.messageId)));
        for (const m of chosen) ch.ack(m);
        const discarded = [...new Set(chosen.map((m) => String(m.properties.messageId)))];
        return { discarded, notFound: messageIds.filter((id) => !discarded.includes(id)), messages: affected(chosen) };
      })
    );
  }

  private async withFetched<T>(
    queue: ServiceQueue,
    limit: number,
    fn: (ch: Channel, fetched: GetMessage[], count: number) => Promise<T>
  ): Promise<T> {
    const ch = await openChannel();
    ch.on("error", () => {});
    try {
      const dlq = deadLetterQueueOf(queue);
      const { messageCount } = await ch.assertQueue(dlq, { durable: true });
      const fetched = await fetchAll(ch, dlq, limit);
      return await fn(ch, fetched, messageCount);
    } finally {
      await ch.close().catch(() => {});
    }
  }
}

async function fetchAll(ch: Channel | ConfirmChannel, queue: string, limit: number): Promise<GetMessage[]> {
  await ch.assertQueue(queue, { durable: true });
  const out: GetMessage[] = [];
  while (out.length < limit) {
    const m = await ch.get(queue, { noAck: false });
    if (m === false) break;
    out.push(m);
  }
  return out;
}
