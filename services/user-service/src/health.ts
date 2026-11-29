import type { Express } from "express";

const DB_CHECK_TIMEOUT_MS = 3000;

// GET /health — reports 503 when the database cannot be reached, so the
// gateway's monitoring report (and any uptime checker) sees a real outage
// instead of "ok" from a process that cannot serve requests.
export function registerHealthCheck(
  app: Express,
  serviceName: string,
  sql: { unsafe: (query: string) => PromiseLike<unknown> }
) {
  app.get("/health", async (_req, res) => {
    const started = Date.now();
    try {
      await Promise.race([
        sql.unsafe("select 1"),
        new Promise((_, reject) => setTimeout(() => reject(new Error("database check timed out")), DB_CHECK_TIMEOUT_MS)),
      ]);
      res.json({ status: "ok", service: serviceName, db: "ok", dbLatencyMs: Date.now() - started });
    } catch (err: any) {
      console.error(`[${serviceName}] Health check: database unreachable:`, err?.message || err);
      res.status(503).json({ status: "degraded", service: serviceName, db: "unreachable" });
    }
  });
}

// Log anything that would otherwise crash the process silently.
// - unhandledRejection: logged; the process keeps running.
// - uncaughtException: logged, then exit so PM2 restarts a clean process
//   (state after an uncaught exception is unreliable).
export function installCrashHandlers(serviceName: string) {
  process.on("unhandledRejection", (reason) => {
    console.error(`[${serviceName}] Unhandled promise rejection:`, reason);
  });
  process.on("uncaughtException", (err) => {
    console.error(`[${serviceName}] Uncaught exception — exiting so PM2 can restart:`, err);
    process.exit(1);
  });
}
