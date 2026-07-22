import amqp, { type Channel, type ChannelModel, type ConsumeMessage } from "amqplib";
import { randomUUID } from "node:crypto";
import { env } from "./env.js";
import { EXCHANGE, type Event, type EventName, type EventPayloads } from "./events.js";
import { currentTraceContext } from "./tracing.js";

const DLX = `${EXCHANGE}.dlx`; // dead-letter exchange
const MAX_ATTEMPTS = 5;

let connection: ChannelModel | null = null;
let channel: Channel | null = null;

export async function connect(): Promise<Channel> {
  if (channel) return channel;
  connection = await amqp.connect(env.rabbitUrl);
  channel = await connection.createChannel();
  // Topic exchange: services subscribe to the routing keys (event names)
  // they care about. Durable so topology survives a broker restart.
  await channel.assertExchange(EXCHANGE, "topic", { durable: true });
  // Dead-letter exchange: messages that fail MAX_ATTEMPTS times land here
  // instead of being retried forever or silently dropped.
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

export type Handler = (event: Event) => Promise<void>;

/**
 * Subscribe a service's queue to a set of event routing keys.
 *
 * Delivery is at-least-once (RabbitMQ redelivers on nack / connection loss),
 * so handlers MUST be idempotent — see `withIdempotency`. On handler error
 * we requeue up to MAX_ATTEMPTS via a per-message attempt count, then
 * dead-letter the message so a poison message can't block the queue forever.
 */
export async function subscribe(
  queueName: string,
  routingKeys: EventName[],
  handler: Handler
): Promise<void> {
  const ch = await connect();
  const deadLetterQueue = `${queueName}.dead`;

  await ch.assertQueue(queueName, {
    durable: true,
    deadLetterExchange: DLX,
  });
  await ch.assertQueue(deadLetterQueue, { durable: true });
  for (const key of routingKeys) {
    await ch.bindQueue(queueName, EXCHANGE, key);
    await ch.bindQueue(deadLetterQueue, DLX, key);
  }

  await ch.consume(queueName, async (msg: ConsumeMessage | null) => {
    if (!msg) return;
    let event: Event;
    try {
      event = JSON.parse(msg.content.toString()) as Event;
    } catch {
      ch.nack(msg, false, false); // unparseable → straight to DLX
      return;
    }

    const attempt = (msg.properties.headers?.["x-attempt"] as number | undefined) ?? 1;
    try {
      await handler(event);
      ch.ack(msg);
    } catch (err) {
      console.error(`[${queueName}] handling ${event.name} (${event.id}) failed, attempt ${attempt}:`, err);
      if (attempt >= MAX_ATTEMPTS) {
        // Give up: reject without requeue so it dead-letters.
        ch.nack(msg, false, false);
        return;
      }
      // Republish with an incremented attempt count and a small backoff,
      // then ack the original so it isn't also sitting in the queue.
      const delay = Math.min(2000, 100 * 2 ** (attempt - 1));
      setTimeout(() => {
        ch.publish(EXCHANGE, event.name, msg.content, {
          persistent: true,
          messageId: event.id,
          headers: { "x-attempt": attempt + 1 },
        });
        ch.ack(msg);
      }, delay);
    }
  });
}

export async function closeBus(): Promise<void> {
  await channel?.close().catch(() => {});
  await connection?.close().catch(() => {});
  channel = null;
  connection = null;
}
