const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { badRequest, conflict, notFound } = require("../../lib/errors");
const { toCsv } = require("../../lib/csv");
const { STATUS_SQL, SERVED_PROGRESS_SQL, progressSummary, progressTree, servedVersion } = require("./common");
const { insertPayment, checkMoney } = require("../payments/payments.service");
const notify = require("../notifications/notify");
const { scopeWhere } = require("../../lib/scope");

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPORT_LIMIT = 10000;

const SELECT_SQL = `SELECT e.*, ${STATUS_SQL} AS status,
    u.email, u.first_name, u.last_name, u.status AS user_status,
    c.slug AS course_slug, c.status AS course_status, COALESCE(sv.title, ct.title) AS course_title,
    sv.total_lessons, sv.completed_lessons,
    g.first_name AS granted_by_first, g.last_name AS granted_by_last,
    rv.first_name AS revoked_by_first, rv.last_name AS revoked_by_last,
    pay.paid_count, pay.free_count, pay.paid_total, pay.paid_currency, pay.last_paid_at
  FROM enrolments e
  JOIN users u ON u.id = e.user_id
  LEFT JOIN user_preferences up ON up.user_id = u.id
  JOIN courses c ON c.id = e.course_id
  LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
  LEFT JOIN users g ON g.id = e.granted_by
  LEFT JOIN users rv ON rv.id = e.revoked_by
  ${SERVED_PROGRESS_SQL}
  LEFT JOIN LATERAL (
    SELECT COUNT(*) FILTER (WHERE p.method <> 'complimentary')::int AS paid_count,
      COUNT(*) FILTER (WHERE p.method = 'complimentary')::int AS free_count,
      COALESCE(SUM(p.amount_minor), 0)::bigint AS paid_total, MIN(p.currency) AS paid_currency,
      MAX(p.paid_at) AS last_paid_at
    FROM payments p WHERE p.enrolment_id = e.id AND p.purpose = 'course' AND p.voided_at IS NULL
  ) pay ON TRUE`;

/** paid: money received; free: complimentary only; unpaid: no (unvoided) course payment. */
const paymentStatus = (r) => (r.paid_count > 0 ? "paid" : r.free_count > 0 ? "free" : "unpaid");
const PAYMENT_SQL = {
  paid: "EXISTS (SELECT 1 FROM payments p WHERE p.enrolment_id = e.id AND p.purpose = 'course' AND p.voided_at IS NULL AND p.method <> 'complimentary')",
  free: "NOT EXISTS (SELECT 1 FROM payments p WHERE p.enrolment_id = e.id AND p.purpose = 'course' AND p.voided_at IS NULL AND p.method <> 'complimentary') AND EXISTS (SELECT 1 FROM payments p WHERE p.enrolment_id = e.id AND p.purpose = 'course' AND p.voided_at IS NULL)",
  unpaid: "NOT EXISTS (SELECT 1 FROM payments p WHERE p.enrolment_id = e.id AND p.purpose = 'course' AND p.voided_at IS NULL)",
};

const person = (id, first, last) => (id ? { id, name: [first, last].filter(Boolean).join(" ") || null } : null);

function toEnrolment(row) {
  return {
    id: row.id,
    status: row.status,
    source: row.source,
    grantedAt: row.granted_at,
    grantedBy: person(row.granted_by, row.granted_by_first, row.granted_by_last),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedBy: person(row.revoked_by, row.revoked_by_first, row.revoked_by_last),
    revokeReason: row.revoke_reason,
    note: row.note,
    completedAt: row.completed_at,
    lastAccessedAt: row.last_accessed_at,
    student: { id: row.user_id, email: row.email, firstName: row.first_name, lastName: row.last_name, status: row.user_status },
    course: { id: row.course_id, slug: row.course_slug, title: row.course_title, status: row.course_status },
    progress: progressSummary(row.completed_lessons, row.total_lessons),
    payment: {
      status: paymentStatus(row),
      // Sum of unvoided course payments (in one currency in practice).
      totalMinor: Number(row.paid_total ?? 0),
      currency: row.paid_currency ?? null,
      lastPaidAt: row.last_paid_at ?? null,
    },
  };
}

// Fields recorded in the audit log.
const auditShape = (row) => ({
  userId: row.user_id,
  courseId: row.course_id,
  expiresAt: row.expires_at,
  revokedAt: row.revoked_at,
  revokeReason: row.revoke_reason,
});

function buildFilters({ q, courseId, userId, status, payment, courseIds }) {
  const where = [];
  const values = [];
  scopeWhere(courseIds, "e.course_id", where, values);
  if (q) {
    values.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    const p = `$${values.length}`;
    where.push(`(u.email ILIKE ${p} OR (u.first_name || ' ' || u.last_name) ILIKE ${p}
      OR c.slug ILIKE ${p} OR ct.title ILIKE ${p})`);
  }
  if (courseId) {
    values.push(courseId);
    where.push(`e.course_id = $${values.length}`);
  }
  if (userId) {
    values.push(userId);
    where.push(`e.user_id = $${values.length}`);
  }
  if (status === "completed") where.push("e.completed_at IS NOT NULL");
  else if (status === "in_progress") where.push(`e.completed_at IS NULL AND ${STATUS_SQL} = 'active'`);
  else if (status) {
    values.push(status);
    where.push(`${STATUS_SQL} = $${values.length}`);
  }
  if (payment) where.push(PAYMENT_SQL[payment]);
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

const ORDER_SQL = {
  newest: "e.granted_at DESC",
  oldest: "e.granted_at ASC",
  expiresSoon: "e.expires_at ASC NULLS LAST",
  lastActive: "e.last_accessed_at DESC NULLS LAST",
  student: "u.last_name ASC, u.first_name ASC",
};

async function listEnrolments({ sort, page, pageSize, ...filters }) {
  const { whereSql, values } = buildFilters(filters);
  const count = await query(
    `SELECT COUNT(*)::int AS total FROM enrolments e JOIN users u ON u.id = e.user_id
     JOIN courses c ON c.id = e.course_id
     LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
     ${whereSql}`,
    values
  );
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `${SELECT_SQL} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, e.id
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(rows.map(toEnrolment), count.rows[0].total, { page, pageSize });
}

async function findEnrolment(db, id) {
  const { rows } = await db.query(`${SELECT_SQL} WHERE e.id = $1`, [id]);
  return rows[0] ?? null;
}

async function getEnrolmentRowOr404(db, id) {
  const row = await findEnrolment(db, id);
  if (!row) throw notFound("Enrolment not found");
  return row;
}

/** One enrolment with progress on every lesson of the version the student is served. */
async function getEnrolment(id) {
  const db = { query };
  const row = await getEnrolmentRowOr404(db, id);
  const lang = (await query("SELECT language_code FROM user_preferences WHERE user_id = $1", [row.user_id])).rows[0]
    ?.language_code;
  const version = await servedVersion(db, row.course_id, lang ?? null);
  const progressRows = (await query("SELECT * FROM lesson_progress WHERE enrolment_id = $1", [id])).rows;
  const enrolment = toEnrolment(row);
  if (!version) return { ...enrolment, version: null, modules: [], resume: null };
  const tree = progressTree(version.snapshot, progressRows, row.last_lesson_id);
  return {
    ...enrolment,
    progress: tree.progress,
    resume: tree.resume,
    version: { id: version.id, versionNumber: version.version_number, languageCode: version.language_code, publishedAt: version.published_at },
    modules: tree.modules,
  };
}

/** Default expiry from the course's access duration (null = no expiry). */
const defaultExpiry = (course) =>
  course.access_duration_days ? new Date(Date.now() + course.access_duration_days * DAY_MS) : null;

function assertFuture(date, field = "expiresAt") {
  if (date && date <= new Date()) {
    throw badRequest("VALIDATION_ERROR", "The expiry date must be in the future", [
      { location: "body", field, message: "Choose a date in the future" },
    ]);
  }
}

/**
 * Gives a student access to a published course. If the student had access before
 * (revoked or expired), the same enrolment is reactivated and their progress kept.
 * Returns { enrolment, reactivated }.
 */
async function enrol(actor, { userId, courseId, expiresAt, note, payment }, ctx) {
  if (payment) checkMoney(payment, "payment.");
  const result = await withTransaction(async (db) => {
    const user = (await db.query(
      "SELECT u.id, r.name AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1",
      [userId]
    )).rows[0];
    if (!user) throw badRequest("USER_NOT_FOUND", "Student not found", [{ location: "body", field: "userId", message: "Student not found" }]);
    if (user.role !== "student") {
      throw badRequest("NOT_A_STUDENT", "Only students can be enrolled in courses", [
        { location: "body", field: "userId", message: "Choose a student account" },
      ]);
    }
    const course = (await db.query("SELECT * FROM courses WHERE id = $1 FOR SHARE", [courseId])).rows[0];
    if (!course) throw badRequest("COURSE_NOT_FOUND", "Course not found", [{ location: "body", field: "courseId", message: "Course not found" }]);
    if (course.status === "archived") throw conflict("COURSE_ARCHIVED", "This course is archived. Restore it before enrolling students.");
    if (course.status !== "published") throw conflict("COURSE_NOT_PUBLISHED", "Publish the course before enrolling students");

    const expiry = expiresAt === undefined ? defaultExpiry(course) : expiresAt;
    assertFuture(expiry);

    // Lock any existing enrolment so two grants at once cannot both succeed.
    const existing = (await db.query(
      `SELECT e.*, ${STATUS_SQL} AS status FROM enrolments e WHERE user_id = $1 AND course_id = $2 FOR UPDATE`,
      [userId, courseId]
    )).rows[0];

    if (existing?.status === "active") {
      throw conflict("ALREADY_ENROLLED", "This student already has access to this course");
    }
    let id;
    if (existing) {
      await db.query(
        `UPDATE enrolments SET granted_at = NOW(), granted_by = $2, expires_at = $3, source = 'manual',
           revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, note = $4 WHERE id = $1`,
        [existing.id, actor.id, expiry, note ?? null]
      );
      id = existing.id;
    } else {
      const { rows } = await db.query(
        `INSERT INTO enrolments (user_id, course_id, source, granted_by, expires_at, note)
         VALUES ($1, $2, 'manual', $3, $4, $5) RETURNING id`,
        [userId, courseId, actor.id, expiry, note ?? null]
      );
      id = rows[0].id;
    }
    // Record the payment the student made for this access, if any.
    if (payment) await insertPayment(db, actor, { ...payment, purpose: "course", enrolment: { id, user_id: userId, course_id: courseId } }, ctx);
    const after = await findEnrolment(db, id);
    await audit(db, {
      actor,
      action: existing ? "enrolment.reactivated" : "enrolment.granted",
      entityType: "enrolment",
      entityId: id,
      before: existing ? auditShape(existing) : null,
      after: auditShape(after),
      ctx,
    });
    await notify.enrolmentConfirmed(db, id);
    return { row: after, reactivated: Boolean(existing) };
  });
  return { enrolment: toEnrolment(result.row), reactivated: result.reactivated };
}

async function lockEnrolment(db, id) {
  const { rows } = await db.query(`SELECT e.*, ${STATUS_SQL} AS status FROM enrolments e WHERE id = $1 FOR UPDATE`, [id]);
  if (!rows[0]) throw notFound("Enrolment not found");
  return rows[0];
}

/**
 * Changes the expiry: an exact date, `null` for no expiry, or `days` added to the
 * current expiry (or to today, if access has already expired).
 */
async function extend(actor, id, { expiresAt, days }, ctx) {
  return withTransaction(async (db) => {
    const before = await lockEnrolment(db, id);
    if (before.status === "revoked") throw conflict("ENROLMENT_REVOKED", "Access was revoked. Restore it instead.");
    let expiry = expiresAt;
    if (days !== undefined) {
      if (!before.expires_at) throw conflict("NO_EXPIRY", "This enrolment never expires");
      const base = Math.max(before.expires_at.getTime(), Date.now());
      expiry = new Date(base + days * DAY_MS);
    }
    assertFuture(expiry);
    await db.query("UPDATE enrolments SET expires_at = $2 WHERE id = $1", [id, expiry]);
    const after = await findEnrolment(db, id);
    await audit(db, {
      actor, action: "enrolment.expiry_changed", entityType: "enrolment", entityId: id,
      before: { expiresAt: before.expires_at }, after: { expiresAt: after.expires_at }, ctx,
    });
    return toEnrolment(after);
  });
}

async function revoke(actor, id, { reason }, ctx) {
  return withTransaction(async (db) => {
    const before = await lockEnrolment(db, id);
    if (before.status === "revoked") throw conflict("ALREADY_REVOKED", "Access was already revoked");
    await db.query(
      "UPDATE enrolments SET revoked_at = NOW(), revoked_by = $2, revoke_reason = $3 WHERE id = $1",
      [id, actor.id, reason ?? null]
    );
    const after = await findEnrolment(db, id);
    await audit(db, {
      actor, action: "enrolment.revoked", entityType: "enrolment", entityId: id,
      before: auditShape(before), after: auditShape(after), ctx,
    });
    return toEnrolment(after);
  });
}

/** Undoes a revoke. The expiry stays as it was unless a new one is given. */
async function restore(actor, id, { expiresAt }, ctx) {
  return withTransaction(async (db) => {
    const before = await lockEnrolment(db, id);
    if (before.status !== "revoked") throw conflict("NOT_REVOKED", "Access has not been revoked");
    const expiry = expiresAt === undefined ? before.expires_at : expiresAt;
    if (expiresAt !== undefined) assertFuture(expiry);
    await db.query(
      "UPDATE enrolments SET revoked_at = NULL, revoked_by = NULL, revoke_reason = NULL, expires_at = $2 WHERE id = $1",
      [id, expiry]
    );
    const after = await findEnrolment(db, id);
    await audit(db, {
      actor, action: "enrolment.restored", entityType: "enrolment", entityId: id,
      before: auditShape(before), after: auditShape(after), ctx,
    });
    if (after.status === "active") await notify.enrolmentConfirmed(db, id);
    return toEnrolment(after);
  });
}

const fullName = (first, last) => [first, last].filter(Boolean).join(" ");

/** CSV of the enrolments matching the list filters (newest first, at most 10,000 rows). */
async function exportEnrolments(actor, { sort, courseIds, ...filters }, ctx) {
  const { whereSql, values } = buildFilters({ ...filters, courseIds });
  values.push(EXPORT_LIMIT);
  const { rows } = await query(
    `${SELECT_SQL} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, e.id LIMIT $${values.length}`,
    values
  );
  await audit({ query }, {
    actor, action: "enrolment.exported", entityType: "enrolment", entityId: null,
    after: { filters, rows: rows.length }, ctx,
  });
  const header = [
    "Enrolment ID", "Student", "Email", "Course", "Course slug", "Status", "Progress %", "Lessons completed",
    "Lessons total", "Granted at", "Granted by", "Expires at", "Completed at", "Last accessed at", "Revoked at", "Revoke reason",
    "Payment", "Paid (minor units)", "Paid currency",
  ];
  const lines = rows.map((r) => {
    const p = progressSummary(r.completed_lessons, r.total_lessons);
    return [
      r.id, fullName(r.first_name, r.last_name), r.email, r.course_title, r.course_slug, r.status, p.percent,
      p.completedLessons, p.totalLessons, r.granted_at, fullName(r.granted_by_first, r.granted_by_last),
      r.expires_at, r.completed_at, r.last_accessed_at, r.revoked_at, r.revoke_reason,
      paymentStatus(r), Number(r.paid_total ?? 0), r.paid_currency,
    ];
  });
  return toCsv([header, ...lines]);
}

module.exports = { listEnrolments, getEnrolment, enrol, extend, revoke, restore, exportEnrolments, defaultExpiry };
