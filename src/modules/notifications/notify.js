// One function per event that emails someone. Each loads what its template needs and queues
// the email on the caller's transaction client, so the email is saved with the change.
const env = require("../../config/env");
const { SERVED_PROGRESS_SQL } = require("../enrolments/common");
const { enqueue, fmt, loadSettings } = require("./queue");


const courseLink = (courseId) => `${env.USER_APP_URL}/courses/${courseId}`;
const assessmentLink = (courseId, assessmentId) => `${courseLink(courseId)}/assessments/${assessmentId}`;
const resultLink = (courseId, attemptId) => `${env.USER_APP_URL}/attempts/${attemptId}?course=${courseId}`;

/** An enrolment with the course title in the student's language and their lesson counts. */
const ENROLMENT_SQL = `SELECT e.*, COALESCE(sv.title, ct.title, c.slug) AS course_title,
    COALESCE(sv.total_lessons, 0) AS total_lessons, COALESCE(sv.completed_lessons, 0) AS completed_lessons
  FROM enrolments e
  JOIN courses c ON c.id = e.course_id
  LEFT JOIN user_preferences up ON up.user_id = e.user_id
  LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
  ${SERVED_PROGRESS_SQL}`;

async function enrolmentInfo(db, where, values) {
  return (await db.query(`${ENROLMENT_SQL} WHERE ${where}`, values)).rows[0] ?? null;
}
const enrolmentById = (db, id) => enrolmentInfo(db, "e.id = $1", [id]);
const enrolmentOf = (db, userId, courseId) => enrolmentInfo(db, "e.user_id = $1 AND e.course_id = $2", [userId, courseId]);

/** The day before a moment that is the end of a day reads better as that day (access "until 24 Feb"). */
const accessEndsText = (expiresAt) => (expiresAt ? fmt.date(expiresAt) : fmt.phrase("noEndDate"));

// ---- Account (called after the account change is committed) -----------------

const account = {
  verification: (db, user, link) => enqueue(db, { templateKey: "verification", userId: user.id, data: { link }, relatedType: "user", relatedId: user.id }),
  invitation: (db, user, link) => enqueue(db, { templateKey: "invitation", userId: user.id, data: { link }, relatedType: "user", relatedId: user.id }),
  passwordReset: (db, user, link) => enqueue(db, { templateKey: "password_reset", userId: user.id, data: { link }, relatedType: "user", relatedId: user.id }),
  passwordChanged: (db, user) => enqueue(db, { templateKey: "password_changed", userId: user.id, relatedType: "user", relatedId: user.id }),
  emailChange: (db, user, newEmail, link) =>
    enqueue(db, { templateKey: "email_change", userId: user.id, to: newEmail, data: { link, newEmail }, relatedType: "user", relatedId: user.id }),
  emailChanged: (db, user, oldEmail) =>
    enqueue(db, { templateKey: "email_changed", userId: user.id, to: oldEmail, data: { newEmail: user.email }, relatedType: "user", relatedId: user.id }),
};

// ---- Courses ---------------------------------------------------------------

async function enrolmentConfirmed(db, enrolmentId) {
  const e = await enrolmentById(db, enrolmentId);
  if (!e) return null;
  return enqueue(db, {
    templateKey: "enrolment_confirmed", userId: e.user_id, relatedType: "enrolment", relatedId: e.id,
    data: { courseTitle: e.course_title, accessEnds: accessEndsText(e.expires_at), courseLink: courseLink(e.course_id) },
  });
}

/**
 * A course went live for the first time: tells students who asked for new course emails and
 * aren't enrolled yet, with the title and summary in their language. Students with the setting
 * off are not even queued (one skipped row per student would flood the email log).
 */
async function newCoursePublished(db, courseId) {
  const { rows } = await db.query(
    `SELECT u.id AS user_id, c.slug, sv.title, sv.summary
     FROM courses c
     CROSS JOIN users u
     JOIN roles r ON r.id = u.role_id AND r.name = 'student'
     JOIN user_preferences up ON up.user_id = u.id AND up.email_notifications AND up.email_new_courses
     JOIN LATERAL (
       SELECT v.snapshot->>'title' AS title, v.snapshot->>'summary' AS summary
       FROM course_live_versions lv JOIN course_versions v ON v.id = lv.version_id
       WHERE lv.course_id = c.id AND lv.language_code IN (up.language_code, c.fallback_language_code)
       ORDER BY (lv.language_code = up.language_code) DESC
       LIMIT 1
     ) sv ON TRUE
     WHERE c.id = $1 AND u.status = 'active' AND u.anonymised_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM enrolments e WHERE e.user_id = u.id AND e.course_id = c.id)`,
    [courseId]
  );
  let queued = 0;
  for (const r of rows) {
    const out = await enqueue(db, {
      templateKey: "new_course_published", userId: r.user_id, relatedType: "course", relatedId: courseId,
      dedupeKey: `new_course:${courseId}:${r.user_id}`,
      data: { courseTitle: r.title ?? r.slug, courseSummary: r.summary ?? "", courseLink: `${env.USER_APP_URL}/explore/${encodeURIComponent(r.slug)}` },
    });
    if (out) queued++;
  }
  return queued;
}

/** One line per course for the weekly progress email, in the student's language. */
const progressLine = (e) => (ctx) => {
  const total = e.total_lessons;
  const done = Math.min(e.completed_lessons, total);
  const percent = total ? Math.round((done / total) * 100) : 0;
  return fmt.phrase("progressLine")(ctx)
    .replace("{title}", e.course_title)
    .replace("{percent}", String(percent))
    .replace("{done}", String(done))
    .replace("{total}", String(total));
};

// ---- Payments --------------------------------------------------------------

/** Receipt for a recorded payment (complimentary places get the enrolment email instead). */
async function paymentReceived(db, payment) {
  if (payment.method === "complimentary" || !payment.amount_minor) return null;
  const e = await enrolmentOf(db, payment.user_id, payment.course_id);
  let paidFor = e?.course_title ?? "";
  if (payment.purpose === "retake_fee") {
    const a = (await db.query("SELECT title, translations FROM assessments WHERE id = $1", [payment.assessment_id])).rows[0];
    const course = paidFor;
    paidFor = (ctx) => `${fmt.phrase("retakeFee")(ctx)}: ${a ? fmt.translated(a, "title")(ctx) : ""} (${course})`;
  }
  return enqueue(db, {
    templateKey: "payment_received", userId: payment.user_id, relatedType: "payment", relatedId: payment.id,
    data: {
      amount: fmt.money(payment.amount_minor, payment.currency),
      paidFor,
      paidOn: fmt.date(payment.paid_at),
      method: fmt.phrase(`method_${payment.method}`),
      reference: payment.reference || "–",
    },
  });
}

/** One email for an order paid online (per-course enrolment emails are sent as well). */
async function orderPaid(db, order, items) {
  return enqueue(db, {
    templateKey: "order_paid", userId: order.user_id, relatedType: "order", relatedId: order.id,
    dedupeKey: `order_paid:${order.id}`,
    data: {
      orderNumber: order.number,
      amount: fmt.money(order.total_minor, order.currency),
      items: (ctx) => items.map((i) => `• ${i.title} – ${fmt.money(i.amount_minor, order.currency)(ctx)}`).join("\n"),
      paidOn: fmt.date(order.paid_at),
      ordersLink: `${env.USER_APP_URL}/orders`,
    },
  });
}

/** Refund notice; `amountMinor` is the amount refunded by this refund. */
async function orderRefunded(db, order, amountMinor) {
  return enqueue(db, {
    templateKey: "order_refunded", userId: order.user_id, relatedType: "order", relatedId: order.id,
    data: {
      orderNumber: order.number,
      amount: fmt.money(amountMinor, order.currency),
      ordersLink: `${env.USER_APP_URL}/orders`,
    },
  });
}

// ---- Assessments -----------------------------------------------------------

/**
 * A result that wasn't shown at submission is now visible: written answers were marked, or
 * a hidden result was released. `attempt` is the attempt row after the change.
 */
async function assessmentResult(db, attempt) {
  if (attempt.status !== "graded") return null;
  if (attempt.result_visibility === "none" && !attempt.results_released_at) return null;
  const a = (await db.query("SELECT id, title, translations, course_id FROM assessments WHERE id = $1", [attempt.assessment_id])).rows[0];
  const e = await enrolmentOf(db, attempt.user_id, a.course_id);
  return enqueue(db, {
    templateKey: "assessment_result", userId: attempt.user_id, relatedType: "attempt", relatedId: attempt.id,
    dedupeKey: `assessment_result:${attempt.id}:${attempt.results_released_at ? "released" : "graded"}`,
    data: {
      courseTitle: e?.course_title ?? "",
      assessmentTitle: fmt.translated(a, "title"),
      outcome: fmt.phrase(attempt.passed ? "passed" : "notPassed"),
      score: attempt.score_percent !== null ? `${Number(attempt.score_percent)}%` : "–",
      resultLink: resultLink(a.course_id, attempt.id),
    },
  });
}

async function retakeGranted(db, grant) {
  const a = (await db.query("SELECT id, title, translations, course_id FROM assessments WHERE id = $1", [grant.assessment_id])).rows[0];
  const e = await enrolmentOf(db, grant.user_id, a.course_id);
  return enqueue(db, {
    templateKey: "retake_granted", userId: grant.user_id, relatedType: "retake_grant", relatedId: grant.id,
    data: {
      courseTitle: e?.course_title ?? "",
      assessmentTitle: fmt.translated(a, "title"),
      useBy: grant.expires_at ? fmt.date(grant.expires_at) : fmt.phrase("anyTime"),
      assessmentLink: assessmentLink(a.course_id, a.id),
    },
  });
}

// ---- Certificates ----------------------------------------------------------

/** `cert` is a certificates row (content holds what is printed). */
function certificateIssued(db, cert) {
  return enqueue(db, {
    templateKey: "certificate_issued", userId: cert.user_id, relatedType: "certificate", relatedId: cert.id,
    data: {
      credentialName: cert.content.credentialName,
      certificateNumber: cert.number,
      expiresOn: cert.expires_at ? fmt.date(cert.expires_at) : fmt.phrase("noExpiry"),
      verifyUrl: cert.content.verifyUrl,
    },
  });
}

function certificateRevoked(db, cert) {
  return enqueue(db, {
    templateKey: "certificate_revoked", userId: cert.user_id, relatedType: "certificate", relatedId: cert.id,
    data: { credentialName: cert.content.credentialName, certificateNumber: cert.number },
  });
}

/** Where certificate reminders send students to renew. */
async function renewalLink(db, cert) {
  const settings = await loadSettings(db);
  // The Certificates page shows the renewal options (or "Ask to renew").
  if (!settings.renewal_url) return `${env.USER_APP_URL}/certificates`;
  return settings.renewal_url.replaceAll("{certificateNumber}", encodeURIComponent(cert.number));
}

module.exports = {
  account,
  enrolmentConfirmed,
  paymentReceived,
  orderPaid,
  orderRefunded,
  assessmentResult,
  retakeGranted,
  certificateIssued,
  certificateRevoked,
  renewalLink,
  enrolmentById,
  enrolmentOf,
  courseLink,
  newCoursePublished,
  progressLine,
  ENROLMENT_SQL,
  assessmentLink,
  accessEndsText,
};
