// Puts emails on the queue. Called inside the transaction of the change that causes the
// email, so the email exists exactly when the change does (outbox pattern); the worker sends
// it straight after the commit.
const { query } = require("../../config/db");
const { phrase, localise, locale } = require("../../lib/translations");
const env = require("../../config/env");
const { TEMPLATES, render } = require("./catalog");

/** Asks the worker to look at the queue now (loaded on first use: the worker needs this module). */
let kick = () => require("./worker").kick();
const setKick = (fn) => {
  kick = fn;
};

const appUrlFor = (role) => (role === "student" ? env.USER_APP_URL : env.ADMIN_APP_URL);

/**
 * Value helpers. A template value may be a function of the recipient's language and time
 * zone, so dates and money are written the way the recipient reads them.
 */
const fmt = {
  // A fixed word ("Passed", "any time"…) in the recipient's language.
  phrase: (key) => (ctx) => phrase(ctx.lang, key),
  // Translated content: the field of `row.translations[lang]`, else the row's own text.
  translated: (row, field) => (ctx) => localise(row, row.translations, ctx.lang, [field])[field],
  date: (d) => (ctx) => (d ? new Intl.DateTimeFormat(locale(ctx.lang), { dateStyle: "medium", timeZone: ctx.timeZone }).format(new Date(d)) : null),
  money: (amountMinor, currency) => (ctx) => {
    const f = new Intl.NumberFormat(locale(ctx.lang), { style: "currency", currency });
    const digits = f.resolvedOptions().maximumFractionDigits;
    return f.format(amountMinor / 10 ** digits);
  },
};

async function loadSettings(db = { query }) {
  const row = (await db.query("SELECT * FROM notification_settings")).rows[0];
  if (row) return row;
  // The migration adds the row; put the defaults back if it was ever removed.
  await db.query("INSERT INTO notification_settings DEFAULT VALUES ON CONFLICT DO NOTHING");
  return (await db.query("SELECT * FROM notification_settings")).rows[0];
}

async function recipient(db, userId) {
  const { rows } = await db.query(
    `SELECT u.id, u.email, u.first_name, u.last_name, u.status, r.name AS role,
       p.language_code, p.timezone, p.email_course_updates, p.email_assessment_reminders, p.email_certification_notices,
       p.email_new_courses, p.email_learning_progress, p.email_notifications
     FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN user_preferences p ON p.user_id = u.id
     WHERE u.id = $1`,
    [userId]
  );
  return rows[0] ?? null;
}

/** The template text in a language: staff's text for it, else staff's English, else the default. */
async function templateText(db, key, language) {
  const { rows } = await db.query(
    `SELECT subject, body, language_code FROM email_template_texts
     WHERE template_key = $1 AND language_code IN ($2, 'en')
     ORDER BY (language_code = $2) DESC LIMIT 1`,
    [key, language]
  );
  return rows[0] ? { subject: rows[0].subject, body: rows[0].body } : { subject: TEMPLATES[key].subject, body: TEMPLATES[key].body };
}

async function templateEnabled(db, key) {
  if (!TEMPLATES[key].optional) return true;
  const { rows } = await db.query("SELECT enabled FROM email_template_settings WHERE template_key = $1", [key]);
  return rows[0]?.enabled ?? true;
}

/** Fills the values for a recipient: functions are called with their language and time zone. */
function resolveValues(values, ctx) {
  return Object.fromEntries(Object.entries(values).map(([k, val]) => [k, typeof val === "function" ? val(ctx) : val]));
}

/**
 * Queues one email.
 * @param {{ query: Function, afterCommit?: Function }} db transaction client (or the pool)
 * @param {object} p
 * @param {string} p.templateKey
 * @param {string} [p.userId] recipient account (language, time zone, settings come from it)
 * @param {string} [p.to] address, if not the account's own (e.g. a new email address)
 * @param {object} [p.data] template values (strings, numbers or fmt.* helpers)
 * @param {string} [p.dedupeKey] queued at most once per key (reminders)
 * @param {string} [p.relatedType]
 * @param {string} [p.relatedId]
 * @param {string} [p.createdBy] staff member who caused it (announcements, tests)
 * @param {boolean} [p.isTest] test email from the template editor: never skipped
 * @param {{ subject: string, body: string }} [p.text] text to use instead of the saved template
 * @param {string} [p.language] language to use instead of the recipient's
 * @returns {Promise<{ id: string, status: string } | null>} null when the dedupe key was already used
 */
async function enqueue(db, { templateKey, userId, to, data = {}, dedupeKey = null, relatedType = null, relatedId = null, createdBy = null, isTest = false, text, language }) {
  const tpl = TEMPLATES[templateKey];
  if (!tpl) throw new Error(`Unknown email template ${templateKey}`);
  const user = userId ? await recipient(db, userId) : null;
  const address = to ?? user?.email;
  if (!address) return null;

  const lang = language ?? user?.language_code ?? "en";
  const ctx = { lang, timeZone: user?.timezone || "UTC" };
  const values = resolveValues(
    {
      firstName: user?.first_name ?? "",
      lastName: user?.last_name ?? "",
      email: address,
      appUrl: appUrlFor(user?.role ?? "student"),
      ...data,
    },
    ctx
  );
  const t = text ?? (await templateText(db, templateKey, lang));

  let status = "queued";
  let skipReason = null;
  if (!isTest) {
    if (!(await templateEnabled(db, templateKey))) skipReason = "template_off";
    else if (user && tpl.preference && (user.email_notifications === false || user[tpl.preference] === false)) {
      skipReason = "preference_off";
    }
    else if (user && user.status === "inactive" && tpl.category !== "account") skipReason = "account_inactive";
    if (skipReason) status = "skipped";
  }

  const settings = await loadSettings(db);
  const { rows } = await db.query(
    `INSERT INTO notifications (user_id, to_email, template_key, category, language_code, subject, body, sensitive, status,
       skip_reason, max_attempts, next_attempt_at, dedupe_key, related_type, related_id, is_test, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id, status, to_email`,
    [
      user?.id ?? null, address, templateKey, tpl.category, lang,
      render(t.subject, values).replace(/\s+/g, " ").trim().slice(0, 300), render(t.body, values),
      tpl.sensitive, status, skipReason, settings.max_attempts, status === "queued" ? new Date() : null,
      dedupeKey, relatedType, relatedId, isTest, createdBy,
    ]
  );
  if (!rows[0]) return null;
  if (status === "queued") {
    if (typeof db.afterCommit === "function") db.afterCommit(() => kick());
    else kick();
  }
  return rows[0];
}

module.exports = { enqueue, fmt, loadSettings, templateText, templateEnabled, setKick, appUrlFor };
