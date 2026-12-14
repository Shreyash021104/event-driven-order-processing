import amqp, { type Channel, type ChannelModel, type ConsumeMessage } from "amqplib";
import { randomUUID } from "node:crypto";
import { env } from "./env.js";
import { EXCHANGE, type Event, type EventName, type EventPayloads } from "./events.js";
import { currentTraceContext } from "./tracing.js";

const DLX = `${EXCHANGE}.dlx`; // dead-letter exchange
export const MAX_ATTEMPTS = 5;

let connection: ChannelModel | null = null;
let channel: Channel | null = null;

export async function connect(): Promise<Channel> {
  if (channel) return channel;
  connection = await amqp.connect(env.rabbitUrl);
  channel = await connection.createChannel();
  // Topic exchange: services subscribe to the routing keys (event names)
  // they care about. Durable so topology survives a broker restart.
  await channel.assertExchange(EXCHANGE, "topic", { durable: true });
  // Legacy dead-letter exchange. Queues still declare it (changing queue
  // arguments breaks existing brokers), but failed messages are now parked
  // per service with sendToQueue, see processDelivery.
  await channel.assertExchange(DLX, "topic", { durable: true });
  await channel.prefetch(10); // don't fire-hose a consumer; ack-driven flow
  return channel;
}

// Build the event envelope. Kept separate so the outbox can generate the
// id (and capture trace context) at ENQUEUE time and store it, so a relay
// redelivery reuses the same id and consumers dedupe it correctly.
export function makeEvent<K extends EventName>(
  name: K,
  orderId: string,
  payload: EventPayloads[K]
): Event<K> {
  return {
    id: randomUUID(),
    name,
    orderId,
    occurredAt: new Date().toISOString(),
    payload,
    trace: currentTraceContext(),
  };
}

// Publish a pre-built envelope as-is (used by the outbox relay).
export function publishEvent(event: Event): void {
  if (!channel) throw new Error("bus not connected");
  channel.publish(EXCHANGE, event.name, Buffer.from(JSON.stringify(event)), {
    persistent: true, // survive broker restart
    messageId: event.id,
    contentType: "application/json",
  });
}

// Convenience direct publish (not transactional — only used for things not
// tied to a DB write, or in tests). Prefer the outbox for anything that must
// commit atomically with a state change.
export async function publish<K extends EventName>(
  name: K,
  orderId: string,
  payload: EventPayloads[K]
): Promise<void> {
  await connect();
  publishEvent(makeEvent(name, orderId, payload));
}

/** What a handler knows about the delivery it is processing. */
export interface Delivery {
  /** 1 on first delivery, then 2, 3... for each automatic retry. */
  attempt: number;
  /** True when an operator replayed this message out of a dead-letter queue. */
  replayed: boolean;
}

export type Handler = (event: Event, delivery: Delivery) => Promise<void>;

/** The dead-letter queue that belongs to one service queue. */
export const deadLetterQueueOf = (queueName: string) => `${queueName}.dead`;

/** The channel operations delivery handling needs (a real amqplib Channel fits). */
export type DeliveryChannel = Pick<Channel, "ack" | "sendToQueue">;

const MAX_REASON_CHARS = 500;

function errorText(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return text.length > MAX_REASON_CHARS ? text.slice(0, MAX_REASON_CHARS) + "..." : text;
}

/**
 * Handle one delivery from `queueName`: run the handler, ack on success,
 * retry with backoff on failure, and after MAX_ATTEMPTS park the message in
 * that service's own dead-letter queue with the reason it failed.
 *
 * Retries and dead letters go straight to ONE queue through the default
 * exchange (sendToQueue), never back through the topic exchange. Publishing
 * a retry to the topic exchange would hand it to every other service bound
 * to that event too, and a routing-key based dead-letter exchange would park
 * one service's poison message in every subscriber's dead-letter queue.
 *
 * Dead-lettering is "copy then ack", not atomic: a crash between the two
 * leaves a second copy, which is safe because consumers are idempotent and
 * replay matches messages by id.
 */
export async function processDelivery(
  ch: DeliveryChannel,
  queueName: string,
  msg: ConsumeMessage,
  handler: Handler,
  opts: { now?: () => Date; schedule?: (fn: () => void, ms: number) => void } = {}
): Promise<void> {
  const now = opts.now ?? (() => new Date());
  const schedule = opts.schedule ?? ((fn, ms) => void setTimeout(fn, ms));
  const headers = (msg.properties.headers ?? {}) as Record<string, unknown>;
  const attempt = Number(headers["x-attempt"] ?? 1) || 1;
  const replayCount = Number(headers["x-replayed"] ?? 0) || 0;
  const routingKey = String(headers["x-routing-key"] ?? msg.fields.routingKey);
  const messageId: string = msg.properties.messageId ?? `unidentified-${randomUUID()}`;

  const deadLetter = (reason: string, attempts: number) => {
    ch.sendToQueue(deadLetterQueueOf(queueName), msg.content, {
      persistent: true,
      messageId,
      contentType: msg.properties.contentType ?? "application/json",
      headers: {
        ...headers,
        "x-attempt": attempts,
        "x-routing-key": routingKey,
        "x-dead-queue": queueName,
        "x-dead-reason": reason,
        "x-dead-at": now().toISOString(),
      },
    });
    ch.ack(msg);
  };

  let event: Event;
  try {
    event = JSON.parse(msg.content.toString()) as Event;
    if (!event || typeof event !== "object" || typeof event.name !== "string") throw new Error("not an event envelope");
  } catch (err) {
    console.error(`[${queueName}] unparseable message ${messageId}, dead-lettering`);
    deadLetter(`unparseable message: ${errorText(err)}`, attempt);
    return;
  }

  try {
    await handler(event, { attempt, replayed: replayCount > 0 });
    ch.ack(msg);
  } catch (err) {
    console.error(`[${queueName}] handling ${event.name} (${event.id}) failed, attempt ${attempt}:`, err);
    if (attempt >= MAX_ATTEMPTS) {
      deadLetter(errorText(err), attempt);
      return;
    }
    // Retry on THIS queue only, with an incremented attempt count and a small
    // backoff, then ack the original so it isn't also sitting in the queue.
    const delay = Math.min(2000, 100 * 2 ** (attempt - 1));
    schedule(() => {
      ch.sendToQueue(queueName, msg.content, {
        persistent: true,
        messageId,
        contentType: msg.properties.contentType ?? "application/json",
        headers: { ...headers, "x-attempt": attempt + 1, "x-routing-key": routingKey },
      });
      ch.ack(msg);
    }, delay);
  }
}

/**
 * Subscribe a service's queue to a set of event routing keys.
 *
 * Delivery is at-least-once (RabbitMQ redelivers on nack / connection loss),
 * so handlers MUST be idempotent (see `withIdempotency`). Failures are
 * retried up to MAX_ATTEMPTS, then parked in `<queue>.dead`, where an
 * operator can inspect, replay or discard them (see deadletters.ts).
 */
export async function subscribe(
  queueName: string,
  routingKeys: EventName[],
  handler: Handler
): Promise<void> {
  const ch = await connect();
  const deadLetterQueue = deadLetterQueueOf(queueName);

  // The queue arguments must stay exactly as they were in earlier versions,
  // or RabbitMQ refuses to start against an existing broker (PRECONDITION_FAILED).
  await ch.assertQueue(queueName, {
    durable: true,
    deadLetterExchange: DLX,
  });
  await ch.assertQueue(deadLetterQueue, { durable: true });
  for (const key of routingKeys) {
    await ch.bindQueue(queueName, EXCHANGE, key);
    // Earlier versions bound every dead-letter queue to the shared DLX by
    // event name, so one service's poison message was copied into every
    // subscriber's dead-letter queue. Remove that binding if it exists.
    await ch.unbindQueue(deadLetterQueue, DLX, key);
  }

  await ch.consume(queueName, (msg: ConsumeMessage | null) => {
    if (!msg) return;
    processDelivery(ch, queueName, msg, handler).catch((err) =>
      console.error(`[${queueName}] could not ack, retry or dead-letter a message:`, err)
    );
  });
}

/** Open a separate channel on the shared connection (for operator tools). */
export async function openChannel(): Promise<Channel> {
  await connect();
  if (!connection) throw new Error("bus not connected");
  return connection.createChannel();
}

/** A channel with publisher confirms, so a replay only acks once the broker has the copy. */
export async function openConfirmChannel() {
  await connect();
  if (!connection) throw new Error("bus not connected");
  return connection.createConfirmChannel();
}

export async function closeBus(): Promise<void> {
  await channel?.close().catch(() => {});
  await connection?.close().catch(() => {});
  channel = null;
  connection = null;
}
