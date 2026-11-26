const env = require("./config/env");
const app = require("./app");
const { pool } = require("./config/db");
const { ensureStorageDirs } = require("./lib/storage");
const { startScheduler, stopScheduler } = require("./modules/notifications/worker");

async function start() {
  await ensureStorageDirs();
  const server = app.listen(env.PORT, () => {
    console.log(`Server running on http://localhost:${env.PORT} (${env.NODE_ENV})`);
  });
  // Large video uploads can take longer than Node's 5-minute default.
  server.requestTimeout = 60 * 60 * 1000;
  // Sends queued emails and checks for due reminders (NOTIFICATIONS_WORKER=off to disable).
  startScheduler();

  // Finish in-flight requests and close DB connections on shutdown.
  function shutdown(signal) {
    console.log(`${signal} received, shutting down`);
    stopScheduler();
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  }
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
