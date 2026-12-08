// Manual payments: staff record money received (bank transfer, cash…) until an online
// payment provider exists. Payments are never edited or deleted; mistakes are voided.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { badRequest, conflict, notFound } = require("../../lib/errors");
const { toCsv } = require("../../lib/csv");
const notify = require("../notifications/notify");
const { scopeWhere } = require("../../lib/scope");

const EXPORT_LIMIT = 10000;
// Allow a little clock difference between the browser and the server.
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

const SELECT_SQL = `SELECT p.*,
    u.email, u.first_name, u.last_name,
    c.slug AS course_slug, ct.title AS course_title,
    a.title AS assessment_title,
    rb.first_name AS recorded_by_first, rb.last_name AS recorded_by_last,
    vb.first_name AS voided_by_first, vb.last_name AS voided_by_last,
    t.attempt_number AS used_attempt_number,
    ord.number AS order_number
  FROM payments p
  JOIN users u ON u.id = p.user_id
  JOIN courses c ON c.id = p.course_id
  LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
  LEFT JOIN assessments a ON a.id = p.assessment_id
  LEFT JOIN users rb ON rb.id = p.recorded_by
  LEFT JOIN users vb ON vb.id = p.voided_by
  LEFT JOIN assessment_attempts t ON t.id = p.used_attempt_id
  LEFT JOIN orders ord ON ord.id = p.order_id`;

const fullName = (first, last) => [first, last].filter(Boolean).join(" ");
const person = (id, first, last) => (id ? { id, name: fullName(first, last) || null } : null);

function toPayment(r) {
  return {
    id: r.id,
    purpose: r.purpose,
    status: r.voided_at ? "voided" : "paid",
    student: { id: r.user_id, email: r.email, firstName: r.first_name, lastName: r.last_name },
    course: { id: r.course_id, slug: r.course_slug, title: r.course_title },
    enrolmentId: r.enrolment_id,
    assessment: r.assessment_id ? { id: r.assessment_id, title: r.assessment_title } : null,
    amountMinor: Number(r.amount_minor),
    currency: r.currency,
    method: r.method,
    reference: r.reference,
    note: r.note,
    paidAt: r.paid_at,
    recordedBy: person(r.recorded_by, r.recorded_by_first, r.recorded_by_last),
    createdAt: r.created_at,
    // Payments made online belong to an order (refund the order instead of voiding them).
    order: r.order_id ? { id: r.order_id, number: r.order_number } : null,
    // Retake fees: the retake this payment paid for, once started.
    usedFor: r.used_attempt_id ? { attemptId: r.used_attempt_id, attemptNumber: r.used_attempt_number, usedAt: r.used_at } : null,
    voided: r.voided_at
      ? { at: r.voided_at, by: person(r.voided_by, r.voided_by_first, r.voided_by_last), reason: r.void_reason }
      : null,
  };
}

const auditShape = (r) => ({
  purpose: r.purpose,
  userId: r.user_id,
  courseId: r.course_id,
  enrolmentId: r.enrolment_id,
  assessmentId: r.assessment_id,
  amountMinor: Number(r.amount_minor),
  currency: r.currency,
  method: r.method,
  reference: r.reference,
  paidAt: r.paid_at,
  voidedAt: r.voided_at,
  voidReason: r.void_reason,
});

function buildFilters({ q, purpose, method, status, courseId, userId, enrolmentId, assessmentId, from, to, courseIds }) {
  const where = [];
  const values = [];
  scopeWhere(courseIds, "p.course_id", where, values);
  const add = (sql, value) => {
    values.push(value);
    where.push(sql.replace("?", `$${values.length}`));
  };
  if (q) {
    values.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    const p = `$${values.length}`;
    where.push(`(u.email ILIKE ${p} OR (u.first_name || ' ' || u.last_name) ILIKE ${p}
      OR p.reference ILIKE ${p} OR c.slug ILIKE ${p} OR ct.title ILIKE ${p})`);
  }
  if (purpose) add("p.purpose = ?", purpose);
  if (method) add("p.method = ?", method);
  if (status === "paid") where.push("p.voided_at IS NULL");
  if (status === "voided") where.push("p.voided_at IS NOT NULL");
  if (courseId) add("p.course_id = ?", courseId);
  if (userId) add("p.user_id = ?", userId);
  if (enrolmentId) add("p.enrolment_id = ?", enrolmentId);
  if (assessmentId) add("p.assessment_id = ?", assessmentId);
  if (from) add("p.paid_at >= ?", from);
  if (to) add("p.paid_at < ?", to);
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

const FROM_SQL = `FROM payments p JOIN users u ON u.id = p.user_id JOIN courses c ON c.id = p.course_id
  LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code`;

const ORDER_SQL = {
  newest: "p.paid_at DESC, p.created_at DESC",
  oldest: "p.paid_at ASC, p.created_at ASC",
  amount: "p.amount_minor DESC, p.paid_at DESC",
};

/** Paginated payments, plus totals per currency of the non-voided payments matching the filters. */
async function listPayments({ sort, page, pageSize, ...filters }) {
  const { whereSql, values } = buildFilters(filters);
  const count = await query(`SELECT COUNT(*)::int AS total ${FROM_SQL} ${whereSql}`, values);
  const totals = await query(
    `SELECT p.currency, SUM(p.amount_minor)::bigint AS amount, COUNT(*)::int AS count ${FROM_SQL}
     ${whereSql ? `${whereSql} AND` : "WHERE"} p.voided_at IS NULL
     GROUP BY p.currency ORDER BY p.currency`,
    values
  );
  const pageValues = [...values, pageSize, (page - 1) * pageSize];
  const { rows } = await query(
    `${SELECT_SQL} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, p.id
     LIMIT $${pageValues.length - 1} OFFSET $${pageValues.length}`,
    pageValues
  );
  return {
    ...paginated(rows.map(toPayment), count.rows[0].total, { page, pageSize }),
    totals: totals.rows.map((t) => ({ currency: t.currency, amountMinor: Number(t.amount), count: t.count })),
  };
}

async function findPayment(db, id) {
  return (await db.query(`${SELECT_SQL} WHERE p.id = $1`, [id])).rows[0] ?? null;
}

async function getPayment(id) {
  const row = await findPayment({ query }, id);
  if (!row) throw notFound("Payment not found");
  return toPayment(row);
}

const fieldError = (code, message, field) => badRequest(code, message, [{ location: "body", field, message }]);

/** Amount, method and date rules shared by every way of recording a payment. */
function checkMoney({ amountMinor, method, paidAt }, prefix = "") {
  if (method === "complimentary" && amountMinor !== 0) {
    throw fieldError("VALIDATION_ERROR", "A complimentary payment has no amount", `${prefix}amountMinor`);
  }
  if (method !== "complimentary" && amountMinor === 0) {
    throw fieldError("VALIDATION_ERROR", "Enter the amount received, or choose Complimentary", `${prefix}amountMinor`);
  }
  if (paidAt && paidAt.getTime() > Date.now() + FUTURE_TOLERANCE_MS) {
    throw fieldError("VALIDATION_ERROR", "The payment date can't be in the future", `${prefix}paidAt`);
  }
}

/**
 * Inserts a payment inside the caller's transaction and audits it. `enrolment` is the
 * enrolment row (user and course come from it).
 */
async function insertPayment(db, actor, { purpose, enrolment, assessmentId = null, amountMinor, currency, method, reference, note, paidAt }, ctx) {
  const { rows } = await db.query(
    `INSERT INTO payments (user_id, purpose, course_id, enrolment_id, assessment_id, amount_minor, currency,
       method, reference, note, paid_at, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [
      enrolment.user_id, purpose, enrolment.course_id, enrolment.id, assessmentId, amountMinor, currency,
      method, reference || null, note || null, paidAt ?? new Date(), actor.id,
    ]
  );
  const row = await findPayment(db, rows[0].id);
  await audit(db, { actor, action: "payment.recorded", entityType: "payment", entityId: row.id, before: null, after: auditShape(row), ctx });
  await notify.paymentReceived(db, row);
  return row;
}

/**
 * Records a payment received outside the platform.
 * - `course`: for an enrolment (`enrolmentId`).
 * - `retake_fee`: for a student's next retake of an assessment (`assessmentId`, `userId`);
 *   it pays the fee of exactly one retake and is used up when that attempt starts.
 */
async function recordPayment(actor, input, ctx) {
  checkMoney(input);
  return toPayment(
    await withTransaction(async (db) => {
      let enrolment;
      let assessmentId = null;
      if (input.purpose === "course") {
        enrolment = (await db.query("SELECT * FROM enrolments WHERE id = $1", [input.enrolmentId])).rows[0];
        if (!enrolment) throw fieldError("ENROLMENT_NOT_FOUND", "Enrolment not found", "enrolmentId");
      } else {
        const assessment = (await db.query("SELECT * FROM assessments WHERE id = $1", [input.assessmentId])).rows[0];
        if (!assessment) throw fieldError("ASSESSMENT_NOT_FOUND", "Assessment not found", "assessmentId");
        if (!assessment.retake_fee_minor) {
          throw conflict("NO_RETAKE_FEE", "This assessment has no retake fee. Set one under its Settings first.");
        }
        enrolment = (await db.query("SELECT * FROM enrolments WHERE user_id = $1 AND course_id = $2", [input.userId, assessment.course_id])).rows[0];
        if (!enrolment) throw fieldError("NOT_ENROLLED", "This student is not enrolled in the course", "userId");
        assessmentId = assessment.id;
      }
      return insertPayment(db, actor, { ...input, enrolment, assessmentId }, ctx);
    })
  );
}

/** Marks a payment as a mistake. Its history stays; it no longer counts in totals or as paid. */
async function voidPayment(actor, id, reason, ctx) {
  return toPayment(
    await withTransaction(async (db) => {
      const before = (await db.query("SELECT * FROM payments WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!before) throw notFound("Payment not found");
      if (before.voided_at) throw conflict("ALREADY_VOIDED", "This payment is already voided");
      if (before.order_id) {
        throw conflict("PAID_ONLINE", "This payment was made online. Refund its order instead, so the money goes back to the student.");
      }
      if (before.used_attempt_id) {
        throw conflict("PAYMENT_USED", "This retake fee already paid for an attempt the student started, so it can't be voided");
      }
      await db.query("UPDATE payments SET voided_at = NOW(), voided_by = $2, void_reason = $3 WHERE id = $1", [id, actor.id, reason]);
      const after = await findPayment(db, id);
      await audit(db, { actor, action: "payment.voided", entityType: "payment", entityId: id, before: auditShape(before), after: auditShape(after), ctx });
      return after;
    })
  );
}

/** Minor units to a plain decimal string, using the currency's own number of decimals. */
function minorToDecimal(amountMinor, currency) {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits;
  return (Number(amountMinor) / 10 ** digits).toFixed(digits);
}

const PURPOSE_LABEL = { course: "Course", retake_fee: "Retake fee" };

async function exportPayments(actor, { sort, courseIds, ...filters }, ctx) {
  const { whereSql, values } = buildFilters({ ...filters, courseIds });
  values.push(EXPORT_LIMIT);
  const { rows } = await query(`${SELECT_SQL} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, p.id LIMIT $${values.length}`, values);
  await audit({ query }, { actor, action: "payment.exported", entityType: "payment", entityId: null, after: { filters, rows: rows.length }, ctx });
  const header = [
    "Payment ID", "Paid at", "Student", "Email", "Course", "For", "Assessment", "Amount", "Currency", "Method",
    "Reference", "Note", "Recorded by", "Status", "Void reason",
  ];
  const lines = rows.map((r) => [
    r.id, r.paid_at, fullName(r.first_name, r.last_name), r.email, r.course_title ?? r.course_slug, PURPOSE_LABEL[r.purpose],
    r.assessment_title, minorToDecimal(r.amount_minor, r.currency), r.currency, r.method, r.reference, r.note,
    fullName(r.recorded_by_first, r.recorded_by_last), r.voided_at ? "voided" : "paid", r.void_reason,
  ]);
  return toCsv([header, ...lines]);
}

module.exports = { listPayments, getPayment, recordPayment, voidPayment, exportPayments, insertPayment, checkMoney };
