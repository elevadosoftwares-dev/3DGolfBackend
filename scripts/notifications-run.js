// Checks for due reminders and sends every queued email, then exits.
// For servers where the API's background timers can't be relied on (iisnode stops idle apps):
// schedule `npm run notifications:run` every 15 minutes (Windows Task Scheduler, cron).
require("../src/config/env");
const { pool } = require("../src/config/db");
const { runReminders } = require("../src/modules/notifications/reminders");
const worker = require("../src/modules/notifications/worker");

async function main() {
  const reminders = await runReminders();
  await worker.drain();
  const sent = await worker.processQueue();
  console.log(`Reminders: ${JSON.stringify(reminders)}; last pass: sent ${sent.sent}, failed ${sent.failed}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
