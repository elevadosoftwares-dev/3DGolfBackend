// Staff side of email: templates, reminder settings, the delivery log, retries and course
// announcements.
const { query, withTransaction } = require("../../config/db");
const env = require("../../config/env");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { AppError, badRequest, conflict, notFound } = require("../../lib/errors");
const { toCsv } = require("../../lib/csv");
const { TEMPLATES, COMMON, render, validateText, sampleValues } = require("./catalog");
const { enqueue, loadSettings, templateText } = require("./queue");
const worker = require("./worker");
const notify = require("./notify");
const { userLanguage, localise, assertActiveLanguage } = require("../../lib/translations");

const EXPORT_LIMIT = 10000;
const likePattern = (q) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;
const person = (id, first, last) => (id ? { id, name: `${first ?? ""} ${last ?? ""}`.trim() } : null);

function templateOr404(key) {
  if (!Object.prototype.hasOwnProperty.call(TEMPLATES, key)) throw notFound("Email template not found");
  return TEMPLATES[key];
}

async function activeLanguage(db, code) {
  const row = (await db.query("SELECT code FROM languages WHERE code = $1 AND is_active", [code])).rows[0];
  if (!row) throw badRequest("LANGUAGE_NOT_FOUND", "This language isn't available. Add or activate it under Languages.");
}

function assertText(key, text) {
  const problems = validateText(key, text);
  if (problems.length) {
    throw badRequest("TEMPLATE_INVALID", problems[0].message, problems.map((p) => ({ location: "body", ...p })));
  }
}

// ---------------------------------------------------------------------------
// Templates

async function listTemplates() {
  const texts = (await query("SELECT template_key, language_code, updated_at FROM email_template_texts ORDER BY language_code")).rows;
  const settings = new Map((await query("SELECT template_key, enabled FROM email_template_settings")).rows.map((r) => [r.template_key, r.enabled]));
  return {
    data: Object.entries(TEMPLATES).map(([key, t]) => {
      const mine = texts.filter((r) => r.template_key === key);
      return {
        key,
        name: t.name,
        description: t.description,
        category: t.category,
        preference: t.preference,
        optional: t.optional,
        sensitive: t.sensitive,
        enabled: t.optional ? (settings.get(key) ?? true) : true,
        // Languages with edited text; other languages use the edited English, or the default.
        customLanguages: mine.map((r) => r.language_code),
        updatedAt: mine.reduce((m, r) => (!m || r.updated_at > m ? r.updated_at : m), null),
      };
    }),
  };
}

async function getTemplate(key) {
  const t = templateOr404(key);
  const { rows } = await query(
    `SELECT x.language_code, x.subject, x.body, x.updated_at, u.id AS by_id, u.first_name, u.last_name
     FROM email_template_texts x LEFT JOIN users u ON u.id = x.updated_by
     WHERE x.template_key = $1 ORDER BY x.language_code`,
    [key]
  );
  const enabled = t.optional ? ((await query("SELECT enabled FROM email_template_settings WHERE template_key = $1", [key])).rows[0]?.enabled ?? true) : true;
  return {
    key,
    name: t.name,
    description: t.description,
    category: t.category,
    preference: t.preference,
    optional: t.optional,
    sensitive: t.sensitive,
    enabled,
    variables: Object.entries({ ...COMMON, ...t.variables }).map(([name, v]) => ({
      name, label: v.label, sample: v.sample, required: t.required.includes(name), common: Boolean(COMMON[name]),
    })),
    defaultText: { subject: t.subject, body: t.body },
    translations: rows.map((r) => ({
      languageCode: r.language_code, subject: r.subject, body: r.body, updatedAt: r.updated_at,
      updatedBy: person(r.by_id, r.first_name, r.last_name),
    })),
  };
}

async function saveTranslation(actor, key, lang, { subject, body }, ctx) {
  templateOr404(key);
  assertText(key, { subject, body });
  return withTransaction(async (db) => {
    await activeLanguage(db, lang);
    const before = (await db.query("SELECT subject, body FROM email_template_texts WHERE template_key = $1 AND language_code = $2", [key, lang])).rows[0];
    await db.query(
      `INSERT INTO email_template_texts (template_key, language_code, subject, body, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (template_key, language_code) DO UPDATE SET subject = $3, body = $4, updated_by = $5, updated_at = NOW()`,
      [key, lang, subject, body, actor.id]
    );
    await audit(db, {
      actor, action: "email_template.saved", entityType: "email_template", entityId: key,
      before: before ? { key, language: lang, ...before } : null, after: { key, language: lang, subject, body }, ctx,
    });
    return null;
  }).then(() => getTemplate(key));
}

/** Goes back to the default text for a language. */
async function resetTranslation(actor, key, lang, ctx) {
  templateOr404(key);
  await withTransaction(async (db) => {
    const { rows } = await db.query("DELETE FROM email_template_texts WHERE template_key = $1 AND language_code = $2 RETURNING subject, body", [key, lang]);
    if (!rows[0]) throw notFound("This language has no edited text");
    await audit(db, { actor, action: "email_template.reset", entityType: "email_template", entityId: key, before: { key, language: lang, ...rows[0] }, ctx });
  });
  return getTemplate(key);
}

async function setEnabled(actor, key, enabled, ctx) {
  const t = templateOr404(key);
  if (!t.optional) throw conflict("ALWAYS_SENT", "This email is always sent and can't be switched off");
  await withTransaction(async (db) => {
    await db.query(
      `INSERT INTO email_template_settings (template_key, enabled, updated_by) VALUES ($1, $2, $3)
       ON CONFLICT (template_key) DO UPDATE SET enabled = $2, updated_by = $3, updated_at = NOW()`,
      [key, enabled, actor.id]
    );
    await audit(db, { actor, action: enabled ? "email_template.enabled" : "email_template.disabled", entityType: "email_template", entityId: key, after: { key }, ctx });
  });
  return getTemplate(key);
}

/** The text filled with sample values. Unsaved text can be passed to see it before saving. */
async function previewTemplate(key, { language = "en", subject, body }) {
  templateOr404(key);
  const text = subject !== undefined && body !== undefined ? { subject, body } : await templateText({ query }, key, language);
  const values = sampleValues(key);
  return {
    subject: render(text.subject, values).replace(/\s+/g, " ").trim(),
    body: render(text.body, values),
    problems: validateText(key, text),
  };
}

/** Sends the template, filled with sample values, to the staff member's own address. */
async function sendTest(actor, key, { language = "en", subject, body }, ctx) {
  const t = templateOr404(key);
  let text;
  if (subject !== undefined && body !== undefined) {
    assertText(key, { subject, body });
    text = { subject, body };
  } else text = await templateText({ query }, key, language);
  const own = Object.fromEntries(Object.keys(t.variables).map((n) => [n, sampleValues(key)[n]]));
  const row = await withTransaction(async (db) => {
    await activeLanguage(db, language);
    const queued = await enqueue(db, {
      templateKey: key, userId: actor.id, data: own, isTest: true, createdBy: actor.id, language,
      text: { subject: `[Test] ${text.subject}`, body: text.body },
    });
    await audit(db, { actor, action: "email_template.test_sent", entityType: "email_template", entityId: key, after: { key, language }, ctx });
    return queued;
  });
  return { id: row.id, status: row.status, to: row.to_email };
}

// ---------------------------------------------------------------------------
// Settings

function toSettings(r) {
  return {
    courseExpiryDays: r.course_expiry_days,
    certificateExpiryDays: r.certificate_expiry_days,
    retakeDeadlineDays: r.retake_deadline_days,
    renewalUrl: r.renewal_url,
    defaultRenewalUrl: `${env.USER_APP_URL}/certificates`,
    maxAttempts: r.max_attempts,
    remindersRanAt: r.reminders_ran_at,
    updatedAt: r.updated_at,
    // How this server sends: "console" prints emails instead of sending them.
    transport: env.MAIL_TRANSPORT,
    backgroundWorker: env.NOTIFICATIONS_WORKER === "on",
    reminderIntervalMinutes: env.NOTIFICATION_REMINDER_MINUTES,
  };
}

async function getSettings() {
  return toSettings(await loadSettings());
}

async function saveSettings(actor, s, ctx) {
  const sorted = (a) => [...new Set(a)].sort((x, y) => y - x);
  return withTransaction(async (db) => {
    const before = await loadSettings(db);
    const { rows } = await db.query(
      `UPDATE notification_settings SET course_expiry_days = $1, certificate_expiry_days = $2, retake_deadline_days = $3,
         renewal_url = $4, max_attempts = $5, updated_by = $6, updated_at = NOW() RETURNING *`,
      [sorted(s.courseExpiryDays), sorted(s.certificateExpiryDays), sorted(s.retakeDeadlineDays), s.renewalUrl, s.maxAttempts, actor.id]
    );
    await audit(db, {
      actor, action: "notification_settings.updated", entityType: "notification_settings", entityId: null,
      before: toSettings(before), after: toSettings(rows[0]), ctx,
    });
    return toSettings(rows[0]);
  });
}

// ---------------------------------------------------------------------------
// Delivery log

const LOG_SELECT = `SELECT n.*, u.first_name, u.last_name, cb.first_name AS cb_first, cb.last_name AS cb_last
  FROM notifications n
  LEFT JOIN users u ON u.id = n.user_id
  LEFT JOIN users cb ON cb.id = n.created_by`;

const SKIP_LABEL = {
  template_off: "This email is switched off",
  preference_off: "The student turned these emails off",
  account_inactive: "The account is deactivated",
};

function toNotification(r) {
  return {
    id: r.id,
    to: r.to_email,
    user: r.user_id ? { id: r.user_id, name: `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() } : null,
    templateKey: r.template_key,
    templateName: TEMPLATES[r.template_key]?.name ?? r.template_key,
    category: r.category,
    languageCode: r.language_code,
    subject: r.subject,
    status: r.status,
    skipReason: r.skip_reason,
    skipReasonText: r.skip_reason ? SKIP_LABEL[r.skip_reason] ?? r.skip_reason : null,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error,
    sentAt: r.sent_at,
    isTest: r.is_test,
    sensitive: r.sensitive,
    related: r.related_type ? { type: r.related_type, id: r.related_id } : null,
    createdBy: person(r.created_by, r.cb_first, r.cb_last),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    canRetry: (r.status === "failed" || r.status === "cancelled") && r.body !== null,
    canCancel: r.status === "queued",
  };
}

function buildFilters({ q, status, templateKey, category, userId, relatedType, relatedId, from, to }) {
  const where = [];
  const values = [];
  const add = (sql, value) => {
    values.push(value);
    where.push(sql.replaceAll("?", `$${values.length}`));
  };
  if (q) {
    values.push(likePattern(q));
    const p = `$${values.length}`;
    where.push(`(n.to_email ILIKE ${p} OR n.subject ILIKE ${p} OR (u.first_name || ' ' || u.last_name) ILIKE ${p})`);
  }
  if (status) add("n.status = ?", status);
  if (templateKey) add("n.template_key = ?", templateKey);
  if (category) add("n.category = ?", category);
  if (userId) add("n.user_id = ?", userId);
  if (relatedType) add("n.related_type = ?", relatedType);
  if (relatedId) add("n.related_id = ?", relatedId);
  if (from) add("n.created_at >= ?", from);
  if (to) add("n.created_at < ?", to);
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

const FROM_SQL = "FROM notifications n LEFT JOIN users u ON u.id = n.user_id";

async function listNotifications({ page, pageSize, ...filters }) {
  const { whereSql, values } = buildFilters(filters);
  const count = await query(`SELECT COUNT(*)::int AS total ${FROM_SQL} ${whereSql}`, values);
  const pageValues = [...values, pageSize, (page - 1) * pageSize];
  const { rows } = await query(
    `${LOG_SELECT} ${whereSql} ORDER BY n.created_at DESC, n.id LIMIT $${pageValues.length - 1} OFFSET $${pageValues.length}`,
    pageValues
  );
  return paginated(rows.map(toNotification), count.rows[0].total, { page, pageSize });
}

/** Counts by status, for the cards above the log. */
async function summary() {
  const { rows } = await query(
    `SELECT status, COUNT(*)::int AS total, COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '7 days')::int AS week
     FROM notifications GROUP BY status`
  );
  const out = { queued: 0, sending: 0, sent: 0, failed: 0, skipped: 0, cancelled: 0 };
  const week = { ...out };
  for (const r of rows) {
    out[r.status] = r.total;
    week[r.status] = r.week;
  }
  const settings = await loadSettings();
  return { total: out, lastSevenDays: week, remindersRanAt: settings.reminders_ran_at };
}

async function getNotification(id) {
  const row = (await query(`${LOG_SELECT} WHERE n.id = $1`, [id])).rows[0];
  if (!row) throw notFound("Email not found");
  const deliveries = (await query("SELECT * FROM notification_deliveries WHERE notification_id = $1 ORDER BY attempted_at, id", [id])).rows;
  return {
    ...toNotification(row),
    // Emails with a one-time sign-in link are never shown: anyone reading the log could use it.
    body: row.sensitive ? null : row.body,
    bodyHidden: row.sensitive,
    deliveries: deliveries.map((d) => ({ id: Number(d.id), attemptedAt: d.attempted_at, success: d.success, error: d.error, response: d.response })),
  };
}

async function requeue(db, id) {
  const settings = await loadSettings(db);
  // A retry gets a fresh set of tries.
  await db.query(
    `UPDATE notifications SET status = 'queued', next_attempt_at = NOW(), locked_at = NULL,
       max_attempts = attempts + $2 WHERE id = $1`,
    [id, settings.max_attempts]
  );
}

async function retry(actor, id, ctx) {
  await withTransaction(async (db) => {
    const row = (await db.query("SELECT * FROM notifications WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!row) throw notFound("Email not found");
    if (row.status !== "failed" && row.status !== "cancelled") {
      throw conflict("NOT_RETRYABLE", row.status === "skipped" ? "This email was skipped on purpose and can't be sent" : "Only failed or cancelled emails can be retried");
    }
    if (row.body === null) throw conflict("LINK_EXPIRED", "The one-time link in this email has expired. Ask the person to request a new one.");
    await requeue(db, id);
    await audit(db, { actor, action: "notification.retried", entityType: "notification", entityId: id, before: { status: row.status, lastError: row.last_error }, ctx });
    db.afterCommit(() => worker.kick());
  });
  return getNotification(id);
}

/** Retries every failed email (that can still be sent) matching the filters. */
async function retryFailed(actor, filters, ctx) {
  const retried = await withTransaction(async (db) => {
    const { whereSql, values } = buildFilters({ ...filters, status: "failed" });
    const { rows } = await db.query(`SELECT n.id ${FROM_SQL} ${whereSql} AND n.body IS NOT NULL FOR UPDATE OF n`, values);
    for (const r of rows) await requeue(db, r.id);
    await audit(db, { actor, action: "notification.bulk_retried", entityType: "notification", entityId: null, after: { count: rows.length, filters }, ctx });
    if (rows.length) db.afterCommit(() => worker.kick());
    return rows.length;
  });
  return { retried };
}

async function cancel(actor, id, ctx) {
  await withTransaction(async (db) => {
    const row = (await db.query("SELECT * FROM notifications WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!row) throw notFound("Email not found");
    if (row.status !== "queued") throw conflict("NOT_CANCELLABLE", "Only emails waiting to be sent can be cancelled");
    await db.query("UPDATE notifications SET status = 'cancelled', next_attempt_at = NULL WHERE id = $1", [id]);
    await audit(db, { actor, action: "notification.cancelled", entityType: "notification", entityId: id, ctx });
  });
  return getNotification(id);
}

async function exportNotifications(actor, filters, ctx) {
  const { whereSql, values } = buildFilters(filters);
  const { rows } = await query(`${LOG_SELECT} ${whereSql} ORDER BY n.created_at DESC LIMIT ${EXPORT_LIMIT + 1}`, values);
  if (rows.length > EXPORT_LIMIT) {
    throw new AppError(400, "EXPORT_TOO_LARGE", `More than ${EXPORT_LIMIT} emails match. Narrow the filters (for example a date range).`);
  }
  await audit({ query }, { actor, action: "notification.exported", entityType: "notification", entityId: null, after: { count: rows.length, filters }, ctx });
  const header = ["Created", "To", "Student", "Email", "Category", "Language", "Subject", "Status", "Skip reason", "Tries", "Sent", "Last error", "Test"];
  const lines = rows.map((r) => {
    const n = toNotification(r);
    return [
      n.createdAt?.toISOString(), n.to, n.user?.name ?? "", n.templateName, n.category, n.languageCode, n.subject, n.status,
      n.skipReasonText ?? "", n.attempts, n.sentAt?.toISOString() ?? "", n.lastError ?? "", n.isTest ? "yes" : "",
    ];
  });
  return toCsv([header, ...lines]);
}

/** Runs the reminder check and sends everything due now (also `npm run notifications:run`). */
async function runNow(actor, ctx) {
  const { runReminders } = require("./reminders");
  const reminders = await runReminders();
  const sent = await worker.processQueue();
  if (actor) await audit({ query }, { actor, action: "notification.run", entityType: "notification", entityId: null, after: { reminders, ...sent }, ctx });
  return { reminders, ...sent };
}

// ---------------------------------------------------------------------------
// Course announcements

function toAnnouncement(r) {
  return {
    id: r.id,
    courseId: r.course_id,
    title: r.title,
    body: r.body,
    // Other languages: { "<code>": { title, body } }
    translations: r.translations ?? {},
    audience: r.audience,
    recipientCount: r.recipient_count,
    createdBy: person(r.created_by, r.cb_first, r.cb_last),
    createdAt: r.created_at,
    emails: r.sent === undefined ? undefined : { sent: r.sent, queued: r.queued, failed: r.failed, skipped: r.skipped },
  };
}

const ANNOUNCEMENT_SELECT = `SELECT a.*, cb.first_name AS cb_first, cb.last_name AS cb_last,
    COUNT(n.id) FILTER (WHERE n.status = 'sent')::int AS sent,
    COUNT(n.id) FILTER (WHERE n.status IN ('queued', 'sending'))::int AS queued,
    COUNT(n.id) FILTER (WHERE n.status = 'failed')::int AS failed,
    COUNT(n.id) FILTER (WHERE n.status IN ('skipped', 'cancelled'))::int AS skipped
  FROM announcements a
  LEFT JOIN users cb ON cb.id = a.created_by
  LEFT JOIN notifications n ON n.related_type = 'announcement' AND n.related_id = a.id`;

async function courseOr404(db, courseId) {
  const row = (await db.query("SELECT id, status FROM courses WHERE id = $1", [courseId])).rows[0];
  if (!row) throw notFound("Course not found");
  return row;
}

async function listAnnouncements(courseId, { page, pageSize }) {
  await courseOr404({ query }, courseId);
  const count = await query("SELECT COUNT(*)::int AS total FROM announcements WHERE course_id = $1", [courseId]);
  const { rows } = await query(
    `${ANNOUNCEMENT_SELECT} WHERE a.course_id = $1 GROUP BY a.id, cb.first_name, cb.last_name
     ORDER BY a.created_at DESC LIMIT $2 OFFSET $3`,
    [courseId, pageSize, (page - 1) * pageSize]
  );
  return paginated(rows.map(toAnnouncement), count.rows[0].total, { page, pageSize });
}

async function findAnnouncement(db, id) {
  return (await db.query(`${ANNOUNCEMENT_SELECT} WHERE a.id = $1 GROUP BY a.id, cb.first_name, cb.last_name`, [id])).rows[0] ?? null;
}

/**
 * Posts an announcement and emails it to the course's students: those with access now
 * (`active`), or everyone enrolled including expired access (`all`). Revoked students never.
 */
async function createAnnouncement(actor, courseId, { title, body, audience, translations = {} }, ctx) {
  const id = await withTransaction(async (db) => {
    for (const lang of Object.keys(translations)) await assertActiveLanguage(db, lang);
    const course = await courseOr404(db, courseId);
    if (course.status !== "published") throw conflict("COURSE_NOT_PUBLISHED", "Announcements can only be posted on a published course");
    const students = (await db.query(
      `SELECT e.id FROM enrolments e JOIN users u ON u.id = e.user_id
       WHERE e.course_id = $1 AND e.revoked_at IS NULL AND u.status <> 'inactive'
         AND ($2 = 'all' OR e.expires_at IS NULL OR e.expires_at > NOW())`,
      [courseId, audience]
    )).rows;
    const { rows } = await db.query(
      `INSERT INTO announcements (course_id, title, body, audience, recipient_count, created_by, translations)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [courseId, title, body, audience, students.length, actor.id, JSON.stringify(translations)]
    );
    const announcementId = rows[0].id;
    const row = { title, body, translations };
    for (const s of students) {
      const e = await notify.enrolmentById(db, s.id);
      // Each student gets the announcement in their language when it was translated.
      const text = localise(row, translations, await userLanguage(db, e.user_id), ["title", "body"]);
      await enqueue(db, {
        templateKey: "course_announcement", userId: e.user_id, relatedType: "announcement", relatedId: announcementId,
        dedupeKey: `announcement:${announcementId}:${e.user_id}`, createdBy: actor.id,
        data: { courseTitle: e.course_title, announcementTitle: text.title, announcementBody: text.body, courseLink: notify.courseLink(courseId) },
      });
    }
    await audit(db, {
      actor, action: "announcement.created", entityType: "course", entityId: courseId,
      after: { announcementId, title, audience, languages: Object.keys(translations), recipients: students.length }, ctx,
    });
    return announcementId;
  });
  return toAnnouncement(await findAnnouncement({ query }, id));
}

/** Removes it from the student app; emails already sent stay sent, unsent ones are cancelled. */
async function deleteAnnouncement(actor, courseId, id, ctx) {
  await withTransaction(async (db) => {
    const row = (await db.query("DELETE FROM announcements WHERE id = $1 AND course_id = $2 RETURNING title", [id, courseId])).rows[0];
    if (!row) throw notFound("Announcement not found");
    const { rowCount } = await db.query(
      "UPDATE notifications SET status = 'cancelled', next_attempt_at = NULL WHERE related_type = 'announcement' AND related_id = $1 AND status = 'queued'",
      [id]
    );
    await audit(db, { actor, action: "announcement.deleted", entityType: "course", entityId: courseId, before: { announcementId: id, title: row.title }, after: { cancelledEmails: rowCount }, ctx });
  });
}

/** Announcements of a course the student is enrolled in (any status but revoked). */
async function announcementsForStudent(userId, courseId, { page, pageSize }) {
  const e = (await query("SELECT revoked_at FROM enrolments WHERE user_id = $1 AND course_id = $2", [userId, courseId])).rows[0];
  if (!e || e.revoked_at) throw new AppError(403, "NOT_ENROLLED", "You are not enrolled in this course");
  const count = await query("SELECT COUNT(*)::int AS total FROM announcements WHERE course_id = $1", [courseId]);
  const { rows } = await query(
    "SELECT id, title, body, translations, created_at FROM announcements WHERE course_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3",
    [courseId, pageSize, (page - 1) * pageSize]
  );
  const lang = await userLanguage({ query }, userId);
  const data = rows.map((r) => localise(r, r.translations, lang, ["title", "body"]));
  return paginated(data.map((r) => ({ id: r.id, title: r.title, body: r.body, createdAt: r.created_at })), count.rows[0].total, { page, pageSize });
}

module.exports = {
  listTemplates, getTemplate, saveTranslation, resetTranslation, setEnabled, previewTemplate, sendTest,
  getSettings, saveSettings,
  listNotifications, summary, getNotification, retry, retryFailed, cancel, exportNotifications, runNow,
  listAnnouncements, createAnnouncement, deleteAnnouncement, announcementsForStudent,
};
