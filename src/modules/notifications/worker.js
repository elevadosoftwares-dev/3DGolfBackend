// Sends queued emails. Safe with several API processes (iisnode can run more than one):
// each claims rows with FOR UPDATE SKIP LOCKED. Failures are retried with growing delays
// until the row's max_attempts, then the row is "failed" until staff retry it.
const { query } = require("../../config/db");
const env = require("../../config/env");
const mailer = require("../../lib/mailer");
const { setKick } = require("./queue");

/** Minutes to wait after the 1st, 2nd, 3rd… failed try. */
const BACKOFF_MINUTES = [1, 5, 15, 60, 240, 720];
const BATCH = 20;
/** A row stuck in "sending" this long belongs to a process that died. */
const STALE_MINUTES = 10;
/** One-time links expire within 7 days; their text is cleared after that even if never sent. */
const SENSITIVE_KEEP_DAYS = 8;

const backoff = (attempt) => BACKOFF_MINUTES[Math.min(attempt, BACKOFF_MINUTES.length) - 1] * 60_000;
const errorText = (err) => String(err?.message ?? err).slice(0, 2000);

async function recover() {
  await query(
    `UPDATE notifications SET status = 'queued', locked_at = NULL, next_attempt_at = NOW()
     WHERE status = 'sending' AND locked_at < NOW() - make_interval(mins => $1)`,
    [STALE_MINUTES]
  );
  await query(
    `UPDATE notifications SET body = NULL
     WHERE sensitive AND body IS NOT NULL AND created_at < NOW() - make_interval(days => $1)`,
    [SENSITIVE_KEEP_DAYS]
  );
}

async function claim(limit) {
  const { rows } = await query(
    `UPDATE notifications SET status = 'sending', locked_at = NOW(), attempts = attempts + 1
     WHERE id IN (
       SELECT id FROM notifications WHERE status = 'queued' AND next_attempt_at <= NOW()
       ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
     RETURNING *`,
    [limit]
  );
  return rows;
}

async function deliver(n) {
  if (n.body === null) {
    // A one-time link that was cleared: it can't be sent any more.
    await query(
      `UPDATE notifications SET status = 'failed', locked_at = NULL, next_attempt_at = NULL,
         last_error = 'The one-time link in this email has expired. Ask the person to request a new one.' WHERE id = $1`,
      [n.id]
    );
    return false;
  }
  try {
    const info = await mailer.sendMail({ to: n.to_email, subject: n.subject, text: n.body });
    await query(
      `UPDATE notifications SET status = 'sent', sent_at = NOW(), locked_at = NULL, next_attempt_at = NULL, last_error = NULL,
         provider_message_id = $2, body = CASE WHEN sensitive THEN NULL ELSE body END
       WHERE id = $1`,
      [n.id, info?.messageId ?? null]
    );
    await query("INSERT INTO notification_deliveries (notification_id, success, response) VALUES ($1, TRUE, $2)", [
      n.id,
      info?.response ? String(info.response).slice(0, 500) : null,
    ]);
    return true;
  } catch (err) {
    const final = n.attempts >= n.max_attempts;
    await query(
      `UPDATE notifications SET status = $2, locked_at = NULL, last_error = $3, next_attempt_at = $4 WHERE id = $1`,
      [n.id, final ? "failed" : "queued", errorText(err), final ? null : new Date(Date.now() + backoff(n.attempts))]
    );
    await query("INSERT INTO notification_deliveries (notification_id, success, error) VALUES ($1, FALSE, $2)", [n.id, errorText(err)]);
    if (final) console.error(`Email ${n.id} ("${n.subject}") failed after ${n.attempts} tries: ${errorText(err)}`);
    return false;
  }
}

let running = null;
let again = false;

/**
 * Sends everything that is due. Calls made while it runs make it look again afterwards.
 * @returns {Promise<{ sent: number, failed: number }>}
 */
function processQueue() {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    const totals = { sent: 0, failed: 0 };
    try {
      await recover();
      do {
        again = false;
        for (;;) {
          const rows = await claim(BATCH);
          for (const n of rows) (await deliver(n)) ? totals.sent++ : totals.failed++;
          if (rows.length < BATCH) break;
        }
      } while (again);
    } finally {
      running = null;
    }
    return totals;
  })();
  return running;
}

const kick = () => {
  setImmediate(() => processQueue().catch((err) => console.error("Email queue failed:", err)));
};
setKick(kick);

/** Waits until nothing is due (tests and the command-line runner). */
async function drain() {
  await processQueue();
  if (running) await running;
}

const timers = [];

/**
 * Starts the background timers: the queue every 30 s (plus straight after each email is
 * queued) and the reminder check every NOTIFICATION_REMINDER_MINUTES. Off when
 * NOTIFICATIONS_WORKER=off (then run `npm run notifications:run` on a schedule).
 */
function startScheduler() {
  if (env.NOTIFICATIONS_WORKER === "off") return;
  const { runReminders } = require("./reminders");
  timers.push(setInterval(kick, 30_000));
  const remind = () => runReminders().catch((err) => console.error("Reminder check failed:", err));
  timers.push(setInterval(remind, env.NOTIFICATION_REMINDER_MINUTES * 60_000));
  timers.push(setTimeout(remind, 15_000));
  kick();
  for (const t of timers) t.unref();
}

function stopScheduler() {
  for (const t of timers.splice(0)) clearInterval(t);
}

module.exports = { processQueue, drain, kick, startScheduler, stopScheduler };
