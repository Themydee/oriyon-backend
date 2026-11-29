import amqplib, { Channel, ChannelModel } from "amqplib";

const EXCHANGE = "oriyon.events";
let channel: Channel | null = null;
let connection: ChannelModel | null = null;

type Handler = (payload: Record<string, unknown>) => Promise<void>;

// Subscriptions are remembered so they can be re-attached after a reconnect.
// (Without this, auth-service silently stopped processing user.created —
// i.e. new accounts — after any RabbitMQ connection drop.)
const subscriptions = new Map<string, Handler>();

// A failed handler is retried a few times with a growing delay before the
// message is given up on.
const MAX_HANDLER_RETRIES = 3;

// ─────────────────────────────────────────────
// CONNECT
// ─────────────────────────────────────────────
export async function connectRabbitMQ(url: string) {
  let retries = 10;
  while (retries > 0) {
    try {
      connection = await amqplib.connect(url);
      channel = await connection.createChannel();
      await channel.assertExchange(EXCHANGE, "topic", { durable: true });
      console.log("[auth-service][RabbitMQ] Connected");

      // Handle channel errors and close events
      channel.on("close", () => {
        console.error("[auth-service][RabbitMQ] Channel closed");
        channel = null;
      });

      channel.on("error", (err) => {
        console.error("[auth-service][RabbitMQ] Channel error:", err.message);
      });

      // Graceful shutdown and reconnection
      connection.on("close", () => {
        console.error("[auth-service][RabbitMQ] Connection closed. Reconnecting...");
        channel = null;
        connection = null;
        setTimeout(() => connectRabbitMQ(url), 5000);
      });

      connection.on("error", (err) => {
        console.error("[auth-service][RabbitMQ] Connection error:", err.message);
        channel = null;
        connection = null;
      });

      // Re-attach consumers registered before a reconnect
      const activeChannel = channel;
      for (const [routingKey, handler] of activeChannel ? subscriptions : []) {
        try {
          await consumeOn(activeChannel!, routingKey, handler);
        } catch (subErr) {
          console.error(`[auth-service][RabbitMQ] Failed to re-subscribe ${routingKey}:`, subErr);
        }
      }

      return channel;
    } catch (err: any) {
      retries--;
      console.error(`[auth-service][RabbitMQ] Connection attempt failed: ${err.message}. Retrying... (${retries} left)`);
      channel = null;
      connection = null;
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  throw new Error("[auth-service][RabbitMQ] Connection failed after all retries");
}

// ─────────────────────────────────────────────
// PUBLISH
// ─────────────────────────────────────────────
export async function publishEvent(
  routingKey: string,
  payload: Record<string, unknown>
) {
  if (!channel) throw new Error("RabbitMQ channel not ready");
  channel.publish(
    EXCHANGE,
    routingKey,
    Buffer.from(JSON.stringify(payload)),
    { persistent: true, contentType: "application/json" }
  );
  console.log(`[auth-service][RabbitMQ] Published → ${routingKey}`);
}

// ─────────────────────────────────────────────
// SUBSCRIBE
// ─────────────────────────────────────────────
export async function subscribeToEvent(routingKey: string, handler: Handler) {
  if (!channel) throw new Error("RabbitMQ channel not ready");
  subscriptions.set(routingKey, handler);
  await consumeOn(channel, routingKey, handler);
}

async function consumeOn(ch: Channel, routingKey: string, handler: Handler) {
  const queueName = `auth-service.${routingKey}`;

  // Durable queue survives broker restarts
  await ch.assertQueue(queueName, { durable: true });
  await ch.bindQueue(queueName, EXCHANGE, routingKey);

  // Only fetch one message at a time — don't overwhelm the handler
  ch.prefetch(1);

  ch.consume(queueName, async (msg) => {
    if (!msg) return;

    try {
      const payload = JSON.parse(msg.content.toString()) as Record<string, unknown>;
      console.log(`[auth-service][RabbitMQ] Received ← ${routingKey}`);
      await handler(payload);
      ch.ack(msg); // success — remove from queue
    } catch (err) {
      console.error(`[auth-service][RabbitMQ] Handler error for ${routingKey}:`, err);
      await retryOrDrop(ch, queueName, routingKey, msg);
    }
  });

  console.log(`[auth-service][RabbitMQ] Subscribed ← ${routingKey} (queue: ${queueName})`);
}

async function retryOrDrop(ch: Channel, queueName: string, routingKey: string, msg: amqplib.ConsumeMessage) {
  const attempt = Number(msg.properties.headers?.["x-retry-count"] ?? 0);
  if (attempt >= MAX_HANDLER_RETRIES) {
    // These queues have no dead-letter queue, so log the full message for manual recovery
    console.error(
      `[auth-service][RabbitMQ] GIVING UP on ${routingKey} after ${attempt + 1} attempts. Message: ${msg.content.toString()}`
    );
    ch.nack(msg, false, false);
    return;
  }
  const delayMs = 5000 * (attempt + 1);
  console.warn(`[auth-service][RabbitMQ] Retrying ${routingKey} in ${delayMs / 1000}s (retry ${attempt + 1}/${MAX_HANDLER_RETRIES})`);
  await new Promise((r) => setTimeout(r, delayMs));
  try {
    ch.sendToQueue(queueName, msg.content, {
      persistent: true,
      contentType: msg.properties.contentType || "application/json",
      headers: { ...(msg.properties.headers || {}), "x-retry-count": attempt + 1 },
    });
    ch.ack(msg);
  } catch (err) {
    console.error(`[auth-service][RabbitMQ] Could not requeue ${routingKey}:`, err);
    ch.nack(msg, false, false);
  }
}