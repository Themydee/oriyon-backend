import amqplib, { Channel, ChannelModel, ConfirmChannel } from "amqplib";

const EXCHANGE = "oriyon.events";
let channel: Channel | null = null;
// Separate confirm channel: RabbitMQ acknowledges each message once it has
// safely stored it, so callers can tell a real publish from a lost one.
let confirmChannel: ConfirmChannel | null = null;
let connection: ChannelModel | null = null;

export async function connectRabbitMQ(url: string) {
  let retries = 10;
  while (retries > 0) {
    try {
      connection = await amqplib.connect(url);
      connection.on("error", (err) => {
        console.error("[applications-service][RabbitMQ] Connection error:", err);
      });
      channel = await connection.createChannel();
      channel.on("error", (err) => {
        console.error("[applications-service][RabbitMQ] Channel error:", err);
      });
      await channel.assertExchange(EXCHANGE, "topic", { durable: true });
      confirmChannel = await connection.createConfirmChannel();
      confirmChannel.on("error", (err) => {
        console.error("[applications-service][RabbitMQ] Confirm channel error:", err);
      });
      confirmChannel.on("close", () => {
        confirmChannel = null;
      });
      connection.on("close", () => {
        console.error("[applications-service][RabbitMQ] Connection closed. Reconnecting...");
        channel = null;
        confirmChannel = null;
        setTimeout(() => connectRabbitMQ(url), 5000);
      });
      console.log("[applications-service][RabbitMQ] Connected");
      return channel;
    } catch {
      retries--;
      console.error(`[applications-service][RabbitMQ] Retrying... (${retries} left)`);
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  throw new Error("RabbitMQ connection failed");
}

export async function publishEvent(routingKey: string, payload: Record<string, unknown>) {
  if (!channel) {
    console.warn(`[applications-service][RabbitMQ] Channel not ready. Skipping event ${routingKey}`);
    return;
  }
  try {
    channel.publish(EXCHANGE, routingKey, Buffer.from(JSON.stringify(payload)), {
      persistent: true,
      contentType: "application/json",
    });
    console.log(`[applications-service][RabbitMQ] Published → ${routingKey}`);
  } catch (err) {
    console.error(`[applications-service][RabbitMQ] Failed to publish ${routingKey}:`, err);
  }
}

// Publish and wait for RabbitMQ to confirm it stored the message.
// Throws if RabbitMQ is not connected, rejects the message, or does not answer
// in time — use it where losing the event would leave data half-done
// (e.g. an approved application with no user account).
export async function publishEventConfirmed(
  routingKey: string,
  payload: Record<string, unknown>,
  timeoutMs = 10_000
): Promise<void> {
  const ch = confirmChannel;
  if (!ch) {
    throw new Error(`RabbitMQ is not connected — could not publish ${routingKey}`);
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out waiting for RabbitMQ to confirm ${routingKey}`)),
      timeoutMs
    );
    try {
      ch.publish(
        EXCHANGE,
        routingKey,
        Buffer.from(JSON.stringify(payload)),
        { persistent: true, contentType: "application/json" },
        (err) => {
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        }
      );
    } catch (err) {
      clearTimeout(timer);
      reject(err);
    }
  });
  console.log(`[applications-service][RabbitMQ] Published (confirmed) → ${routingKey}`);
}

export async function consumeEvent(
  routingKey: string,
  queueName: string,
  handler: (payload: Record<string, unknown>) => Promise<void>
) {
  if (!channel) throw new Error("RabbitMQ channel not ready");
  await channel.assertQueue(queueName, { durable: true });
  await channel.bindQueue(queueName, EXCHANGE, routingKey);
  channel.prefetch(1);
  channel.consume(queueName, async (msg) => {
    if (!msg) return;
    try {
      const payload = JSON.parse(msg.content.toString());
      await handler(payload);
      channel!.ack(msg);
    } catch (err) {
      console.error(`[applications-service][RabbitMQ] Handler error on ${routingKey}:`, err);
      channel!.nack(msg, false, false);
    }
  });
  console.log(`[applications-service][RabbitMQ] Consuming → ${routingKey} (queue: ${queueName})`);
}
