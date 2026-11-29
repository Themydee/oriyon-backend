import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { connectRabbitMQ } from "./rabbitmq";
import shopRouter from "./routes/shop";
import { requireInternalSecret } from "./middleware/internalAuth";
import { registerHealthCheck, installCrashHandlers } from "./health";

const app = express();
const PORT = Number(process.env.PORT) || 3006;
// Set HOST=127.0.0.1 on a single server (EC2/PM2) so only the gateway can reach this port.
const HOST = process.env.HOST || "0.0.0.0";

const queryClient = postgres(process.env.DATABASE_URL!, {
  max: 30,
  idle_timeout: 20,
  connect_timeout: 10,
  connection: {
    statement_timeout: 30000, // Max 30s per query in ms to prevent hung connections
    lock_timeout: 10000,      // Max 10s waiting for a lock in ms before failing safely
  },
});
export const db = drizzle(queryClient);

app.use(helmet());
app.use(cors());
app.use(morgan("dev"));
app.use(express.json());

installCrashHandlers("shop-service");
registerHealthCheck(app, "shop-service", queryClient);

app.use(requireInternalSecret("shop-service"));

app.use("/", shopRouter);


async function ensureShopDbColumnsExist() {
  const client = postgres(process.env.DATABASE_URL!);
  try {
    await client.unsafe(`
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'pending';
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_reference VARCHAR(120);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS paystack_transaction_id VARCHAR(100);
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS metadata JSONB;
      CREATE INDEX IF NOT EXISTS idx_orders_payment_reference ON orders(payment_reference);
    `);
    console.log("[shop-service] Order payment schema columns verified.");
  } catch (err) {
    console.error("[shop-service] Migration check error:", err);
  } finally {
    await client.end();
  }
}

async function bootstrap() {
  app.listen(PORT, HOST, () => {
    console.log(`[shop-service] Running on ${HOST}:${PORT}`);

    ensureShopDbColumnsExist().catch(err => console.error("[shop-service] DB schema init error:", err));

    if (process.env.RABBITMQ_URL) {
      connectRabbitMQ(process.env.RABBITMQ_URL)
        .catch(err => console.error("[shop-service] RabbitMQ connection error:", err));
    }
  });
}

bootstrap().catch(console.error);
