// Certificate renewal: per-course rules and options, students starting and finishing a
// renewal, and the automatic reissue when they complete it.
//
// An option is "complete this course and pass its required assessments". Work counts from
// the renewal's `evidence_since` (when the certificate being renewed was issued), so the
// lessons and assessments that earned the certificate don't count again. A student who had
// already finished the renewal course before that starts it again: their lesson progress
// there is cleared (and kept on the renewal for the record).
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { localise } = require("../../lib/translations");
const { AppError, badRequest, conflict, notFound } = require("../../lib/errors");
const { SERVED_PROGRESS_SQL, STATUS_SQL } = require("../enrolments/common");

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Settings (admin)

async function courseTitles(db, ids, lang = null) {
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    `SELECT c.id, c.slug, c.status, COALESCE(lt.title, ct.title, c.slug) AS title FROM courses c
     LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
     LEFT JOIN course_translations lt ON lt.course_id = c.id AND lt.language_code = $2
     WHERE c.id = ANY($1::uuid[])`,
    [ids, lang]
  );
  return new Map(rows.map((r) => [r.id, r]));
}

async function optionRows(db, courseId) {
  return (await db.query(
    "SELECT * FROM certificate_renewal_options WHERE course_id = $1 ORDER BY position, created_at",
    [courseId]
  )).rows;
}

/** Text shown for an option: its own title, else "Complete <course> and pass its assessment". */
const optionTitle = (o) => o.title || null;

/** Renewal rules and options of a course, for the admin settings screen. */
async function renewalSettings(db, courseId, s) {
  const options = await optionRows(db, courseId);
  const courses = await courseTitles(db, options.map((o) => o.renewal_course_id));
  return {
    renewBeforeDays: s?.renew_before_days ?? 90,
    renewGraceDays: s ? s.renew_grace_days : null,
    renewalExpiryFrom: s?.renewal_expiry_from ?? "expiry",
    renewalOptions: options.map((o) => {
      const c = courses.get(o.renewal_course_id);
      return {
        id: o.id,
        courseId: o.renewal_course_id,
        course: c ? { id: c.id, slug: c.slug, title: c.title, status: c.status } : null,
        sameCourse: o.renewal_course_id === courseId,
        title: optionTitle(o),
        freeAccess: o.free_access,
      };
    }),
  };
}

/**
 * Saves the renewal part of a course's certificate settings (inside the caller's
 * transaction). Options are replaced by the list given, matched on the course to complete.
 */
async function saveRenewalSettings(db, courseId, input) {
  const sets = [];
  const values = [courseId];
  for (const [key, column] of [
    ["renewBeforeDays", "renew_before_days"],
    ["renewGraceDays", "renew_grace_days"],
    ["renewalExpiryFrom", "renewal_expiry_from"],
  ]) {
    if (input[key] === undefined) continue;
    values.push(input[key]);
    sets.push(`${column} = $${values.length}`);
  }
  if (sets.length) await db.query(`UPDATE course_certificate_settings SET ${sets.join(", ")} WHERE course_id = $1`, values);
  if (input.renewalOptions === undefined) return;

  const list = input.renewalOptions;
  const ids = list.map((o) => o.courseId);
  if (new Set(ids).size !== ids.length) {
    throw badRequest("DUPLICATE_RENEWAL_COURSE", "Each course can be a renewal option only once", [
      { location: "body", field: "renewalOptions", message: "Each course can be a renewal option only once" },
    ]);
  }
  const found = await courseTitles(db, ids);
  list.forEach((o, i) => {
    if (!found.has(o.courseId)) {
      throw badRequest("COURSE_NOT_FOUND", "Course not found", [
        { location: "body", field: `renewalOptions.${i}.courseId`, message: "Course not found" },
      ]);
    }
  });
  await db.query(
    "DELETE FROM certificate_renewal_options WHERE course_id = $1 AND NOT (renewal_course_id = ANY($2::uuid[]))",
    [courseId, ids]
  );
  for (const [i, o] of list.entries()) {
    await db.query(
      `INSERT INTO certificate_renewal_options (course_id, renewal_course_id, title, free_access, position)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (course_id, renewal_course_id) DO UPDATE SET title = EXCLUDED.title,
         free_access = EXCLUDED.free_access, position = EXCLUDED.position`,
      [courseId, o.courseId, o.title || null, Boolean(o.freeAccess), i]
    );
  }
}

/** Shape for the audit log. */
const renewalAudit = (s, options) =>
  s && {
    renewBeforeDays: s.renew_before_days,
    renewGraceDays: s.renew_grace_days,
    renewalExpiryFrom: s.renewal_expiry_from,
    renewalOptions: options.map((o) => ({ courseId: o.renewal_course_id, title: o.title, freeAccess: o.free_access })),
  };

// ---------------------------------------------------------------------------
// Window and progress

/**
 * When a certificate can be renewed: from `renew_before_days` before expiry until
 * `renew_grace_days` after it (no end when NULL). Certificates without an expiry date, or
 * that are not current (revoked, replaced), cannot be renewed.
 */
function renewalWindow(cert, s, now = new Date()) {
  if (!cert.expires_at || cert.status !== "active") return null;
  const expires = new Date(cert.expires_at);
  const opensAt = new Date(expires.getTime() - (s?.renew_before_days ?? 90) * DAY_MS);
  const grace = s ? s.renew_grace_days : null;
  const closesAt = grace === null || grace === undefined ? null : new Date(expires.getTime() + grace * DAY_MS);
  const state = now < opensAt ? "not_yet" : closesAt && now > closesAt ? "closed" : "open";
  return { opensAt, closesAt, state };
}

/** The new expiry date of a renewed certificate. */
function renewedExpiry(cert, s, validityMonths, now = new Date()) {
  if (!validityMonths) return null;
  const old = cert.expires_at ? new Date(cert.expires_at) : null;
  const base = s?.renewal_expiry_from === "renewal" || !old || old < now ? now : old;
  const d = new Date(base);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + validityMonths);
  // Keep the day of the month, or the month's last day (31 Jan + 1 month = 28/29 Feb).
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/**
 * How far a student is with a renewal: lessons of the course they are served, and the
 * course's required assessments passed (with a visible result) since `evidence_since`.
 */
async function renewalProgress(db, renewal, lang = null) {
  const e = (await db.query(
    `SELECT e.*, ${STATUS_SQL} AS status, sv.total_lessons, sv.completed_lessons
     FROM enrolments e JOIN courses c ON c.id = e.course_id
     LEFT JOIN user_preferences up ON up.user_id = e.user_id
     ${SERVED_PROGRESS_SQL}
     WHERE e.user_id = $1 AND e.course_id = $2`,
    [renewal.user_id, renewal.renewal_course_id]
  )).rows[0];
  const { rows } = await db.query(
    `SELECT a.id, a.title, a.translations, EXISTS (
        SELECT 1 FROM assessment_attempts t
        WHERE t.assessment_id = a.id AND t.user_id = $2 AND t.status = 'graded' AND t.passed
          AND t.started_at >= $3
          AND (t.result_visibility <> 'none' OR t.results_released_at IS NOT NULL)
      ) AS passed
     FROM assessments a
     WHERE a.course_id = $1 AND a.status = 'published' AND a.is_required
     ORDER BY a.created_at`,
    [renewal.renewal_course_id, renewal.user_id, renewal.evidence_since]
  );
  const lessonsTotal = e?.total_lessons ?? 0;
  const lessonsDone = Math.min(e?.completed_lessons ?? 0, lessonsTotal);
  const assessments = rows.map((r) => ({ id: r.id, title: localise(r, r.translations, lang, ["title"]).title, passed: r.passed }));
  const lessonsComplete = lessonsTotal > 0 && lessonsDone >= lessonsTotal;
  return {
    enrolment: e ?? null,
    hasAccess: e?.status === "active",
    lessonsDone,
    lessonsTotal,
    assessments,
    complete: Boolean(e) && !e.revoked_at && lessonsComplete && assessments.every((a) => a.passed),
  };
}

/**
 * Since when a student's attempts count for an assessment of `courseId`: the start of
 * their renewal round on that course, or null when they aren't renewing with it. During a
 * renewal the assessment can be taken again even if passed before, with fresh attempts.
 */
async function attemptRoundSince(db, userId, courseId) {
  const { rows } = await db.query(
    `SELECT MIN(evidence_since) AS since FROM certificate_renewals
     WHERE user_id = $1 AND renewal_course_id = $2 AND status = 'in_progress'`,
    [userId, courseId]
  );
  return rows[0]?.since ?? null;
}

// ---------------------------------------------------------------------------
// Completing (called wherever a certificate may be earned)

/**
 * Finishes the student's open renewals that use this enrolment's course, if their work is
 * complete: the certificate is reissued with a new expiry date. Inside the caller's
 * transaction (the enrolment is locked by it).
 * @returns {Promise<object[]>} the new certificates
 */
async function completeRenewalsFor(db, enrolment) {
  const { rows } = await db.query(
    `SELECT * FROM certificate_renewals WHERE user_id = $1 AND renewal_course_id = $2 AND status = 'in_progress' FOR UPDATE`,
    [enrolment.user_id, enrolment.course_id]
  );
  const issued = [];
  for (const renewal of rows) {
    const cert = await completeIfDone(db, renewal);
    if (cert) issued.push(cert);
  }
  return issued;
}

async function completeIfDone(db, renewal) {
  const progress = await renewalProgress(db, renewal);
  if (!progress.complete) return null;
  const old = (await db.query("SELECT * FROM certificates WHERE id = $1 FOR UPDATE", [renewal.certificate_id])).rows[0];
  if (!old || old.status !== "active") {
    // The certificate was revoked or replaced meanwhile: nothing to renew.
    await db.query("UPDATE certificate_renewals SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1", [renewal.id]);
    return null;
  }
  // Loaded here: the certificates service loads this module.
  const { renewCertificate } = require("./certificates.service");
  const course = (await courseTitles(db, [renewal.renewal_course_id])).get(renewal.renewal_course_id);
  const reason = `Renewed: ${renewal.option_title || `completed ${course?.title ?? "the renewal course"}`}`.slice(0, 500);
  const cert = await renewCertificate(db, old, { reason, renewalId: renewal.id });
  await db.query(
    "UPDATE certificate_renewals SET status = 'completed', completed_at = NOW(), new_certificate_id = $2 WHERE id = $1",
    [renewal.id, cert.id]
  );
  return cert;
}

// ---------------------------------------------------------------------------
// Students

/** Renewal details for one of the student's certificates (null when it can't be renewed). */
async function renewalForStudent(db, cert, lang) {
  if (!cert.expires_at || cert.status !== "active") return null;
  const s = (await db.query("SELECT * FROM course_certificate_settings WHERE course_id = $1", [cert.course_id])).rows[0];
  const options = await optionRows(db, cert.course_id);
  const window = renewalWindow(cert, s);
  const open = (await db.query(
    "SELECT * FROM certificate_renewals WHERE certificate_id = $1 AND status = 'in_progress'",
    [cert.id]
  )).rows[0];
  const courses = await courseTitles(db, [...new Set([...options.map((o) => o.renewal_course_id), open?.renewal_course_id].filter(Boolean))], lang);
  const access = (await db.query(
    `SELECT e.course_id, ${STATUS_SQL} AS status FROM enrolments e WHERE e.user_id = $1 AND e.course_id = ANY($2::uuid[])`,
    [cert.user_id, [...courses.keys()]]
  )).rows;
  const hasAccess = (courseId) => access.some((a) => a.course_id === courseId && a.status === "active");
  const courseRef = (id) => {
    const c = courses.get(id);
    return c ? { id: c.id, slug: c.slug, title: c.title, published: c.status === "published" } : null;
  };
  let current = null;
  if (open) {
    const p = await renewalProgress(db, open, lang);
    const option = options.find((o) => o.id === open.option_id);
    current = {
      id: open.id,
      optionId: open.option_id,
      title: open.option_title,
      course: courseRef(open.renewal_course_id),
      freeAccess: Boolean(option?.free_access),
      startedAt: open.started_at,
      hasAccess: p.hasAccess,
      lessonsDone: p.lessonsDone,
      lessonsTotal: p.lessonsTotal,
      assessments: p.assessments,
    };
  }
  return {
    opensAt: window.opensAt,
    closesAt: window.closesAt,
    state: window.state,
    options: options
      .filter((o) => courses.get(o.renewal_course_id)?.status === "published")
      .map((o) => ({
        id: o.id,
        title: optionTitle(o),
        course: courseRef(o.renewal_course_id),
        sameCourse: o.renewal_course_id === cert.course_id,
        freeAccess: o.free_access,
        hasAccess: hasAccess(o.renewal_course_id),
      })),
    current,
  };
}

/** Gives the student access to a renewal course for free (the course's usual access period). */
async function grantFreeAccess(db, userId, courseId, ctx) {
  const course = (await db.query("SELECT * FROM courses WHERE id = $1", [courseId])).rows[0];
  if (!course || course.status !== "published") throw conflict("COURSE_NOT_AVAILABLE", "This renewal course is not available right now");
  const existing = (await db.query(
    `SELECT e.*, ${STATUS_SQL} AS status FROM enrolments e WHERE user_id = $1 AND course_id = $2 FOR UPDATE`,
    [userId, courseId]
  )).rows[0];
  if (existing?.status === "active") return existing.id;
  if (existing?.status === "revoked") {
    throw new AppError(403, "ACCESS_REVOKED", "Your access to this course was removed. Please contact support to renew.");
  }
  // Loaded here to avoid a load cycle through the enrolments service.
  const { defaultExpiry } = require("../enrolments/enrolments.service");
  const expiry = defaultExpiry(course);
  const note = "Free access to renew a certificate";
  let id;
  if (existing) {
    await db.query("UPDATE enrolments SET granted_at = NOW(), granted_by = NULL, expires_at = $2, note = $3 WHERE id = $1", [existing.id, expiry, note]);
    id = existing.id;
  } else {
    id = (await db.query(
      "INSERT INTO enrolments (user_id, course_id, source, expires_at, note) VALUES ($1, $2, 'manual', $3, $4) RETURNING id",
      [userId, courseId, expiry, note]
    )).rows[0].id;
  }
  await audit(db, {
    actor: { id: userId, role: "student" }, action: existing ? "enrolment.reactivated" : "enrolment.granted",
    entityType: "enrolment", entityId: id, after: { userId, courseId, expiresAt: expiry, note }, ctx,
  });
  return id;
}

/**
 * Starts renewing a certificate with one of its course's options. Starting another option
 * replaces the one in progress. Returns the certificate id (the caller re-reads it).
 */
async function startRenewal(userId, certificateId, optionId, ctx) {
  return withTransaction(async (db) => {
    const cert = (await db.query("SELECT * FROM certificates WHERE id = $1 FOR UPDATE", [certificateId])).rows[0];
    if (!cert || cert.user_id !== userId || cert.status === "superseded") throw notFound("Certificate not found");
    if (cert.status === "revoked") throw new AppError(403, "CERTIFICATE_REVOKED", "This certificate was revoked");
    if (!cert.expires_at) throw conflict("NO_EXPIRY", "This certificate doesn't expire, so it doesn't need renewing");
    const s = (await db.query("SELECT * FROM course_certificate_settings WHERE course_id = $1", [cert.course_id])).rows[0];
    const window = renewalWindow(cert, s);
    if (window.state === "not_yet") {
      throw conflict("RENEWAL_NOT_OPEN", "You can renew this certificate closer to its expiry date", { opensAt: window.opensAt });
    }
    if (window.state === "closed") {
      throw conflict("RENEWAL_CLOSED", "The time to renew this certificate has passed. Please contact support.", { closesAt: window.closesAt });
    }
    const option = (await db.query(
      "SELECT * FROM certificate_renewal_options WHERE id = $1 AND course_id = $2",
      [optionId, cert.course_id]
    )).rows[0];
    if (!option) throw notFound("Renewal option not found");
    const course = (await db.query("SELECT status FROM courses WHERE id = $1", [option.renewal_course_id])).rows[0];
    if (course?.status !== "published") throw conflict("COURSE_NOT_AVAILABLE", "This renewal course is not available right now");

    const open = (await db.query(
      "SELECT * FROM certificate_renewals WHERE certificate_id = $1 AND status = 'in_progress' FOR UPDATE",
      [cert.id]
    )).rows[0];
    if (open?.option_id === option.id) return cert.id;
    if (open) await db.query("UPDATE certificate_renewals SET status = 'cancelled', cancelled_at = NOW() WHERE id = $1", [open.id]);

    if (option.free_access) await grantFreeAccess(db, userId, option.renewal_course_id, ctx);

    // Work for the certificate being renewed doesn't count again. A student who had
    // finished the renewal course before that goes through it again.
    const since = cert.issued_at;
    const enrolment = (await db.query(
      "SELECT * FROM enrolments WHERE user_id = $1 AND course_id = $2 FOR UPDATE",
      [userId, option.renewal_course_id]
    )).rows[0];
    let previous = null;
    if (enrolment?.completed_at && new Date(enrolment.completed_at) < new Date(since)) {
      const lessons = (await db.query(
        "SELECT lesson_id, completed_at FROM lesson_progress WHERE enrolment_id = $1 AND completed_at IS NOT NULL",
        [enrolment.id]
      )).rows;
      previous = { completedAt: enrolment.completed_at, lessons: lessons.map((l) => ({ lessonId: l.lesson_id, completedAt: l.completed_at })) };
      await db.query(
        "UPDATE lesson_progress SET completed_at = NULL, position_seconds = 0 WHERE enrolment_id = $1",
        [enrolment.id]
      );
      await db.query("UPDATE enrolments SET completed_at = NULL, last_lesson_id = NULL WHERE id = $1", [enrolment.id]);
    }
    const title = option.title || null;
    const { rows } = await db.query(
      `INSERT INTO certificate_renewals (certificate_id, user_id, option_id, renewal_course_id, option_title, evidence_since, previous_progress)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [cert.id, userId, option.id, option.renewal_course_id, title, since, previous ? JSON.stringify(previous) : null]
    );
    await audit(db, {
      actor: { id: userId, role: "student" }, action: "certificate.renewal_started", entityType: "certificate", entityId: cert.id,
      after: { renewalId: rows[0].id, optionId: option.id, renewalCourseId: option.renewal_course_id, progressCleared: Boolean(previous) },
      ctx,
    });
    // Already done (for example the next-level course was finished after this certificate).
    await completeIfDone(db, rows[0]);
    return cert.id;
  });
}

/** Stops the renewal in progress (cleared lesson progress is not restored). */
async function cancelRenewal(userId, certificateId, ctx) {
  return withTransaction(async (db) => {
    const cert = (await db.query("SELECT * FROM certificates WHERE id = $1", [certificateId])).rows[0];
    if (!cert || cert.user_id !== userId || cert.status === "superseded") throw notFound("Certificate not found");
    const { rows } = await db.query(
      "UPDATE certificate_renewals SET status = 'cancelled', cancelled_at = NOW() WHERE certificate_id = $1 AND status = 'in_progress' RETURNING id",
      [certificateId]
    );
    if (!rows[0]) throw conflict("NO_RENEWAL", "You are not renewing this certificate");
    await audit(db, {
      actor: { id: userId, role: "student" }, action: "certificate.renewal_cancelled", entityType: "certificate", entityId: certificateId,
      after: { renewalId: rows[0].id }, ctx,
    });
    return cert.id;
  });
}

/** Renewals of a certificate chain, newest first (admin certificate page). */
async function renewalsForCertificate(db, certificateId) {
  const { rows } = await db.query(
    `SELECT r.*, k.number AS new_number FROM certificate_renewals r
     LEFT JOIN certificates k ON k.id = r.new_certificate_id
     WHERE r.certificate_id = $1 OR r.new_certificate_id = $1
     ORDER BY r.started_at DESC`,
    [certificateId]
  );
  const courses = await courseTitles(db, [...new Set(rows.map((r) => r.renewal_course_id))]);
  const out = [];
  for (const r of rows) {
    const p = r.status === "in_progress" ? await renewalProgress(db, r) : null;
    out.push({
      id: r.id,
      status: r.status,
      title: r.option_title,
      course: courses.get(r.renewal_course_id) ? { id: r.renewal_course_id, title: courses.get(r.renewal_course_id).title } : null,
      startedAt: r.started_at,
      completedAt: r.completed_at,
      cancelledAt: r.cancelled_at,
      progressCleared: Boolean(r.previous_progress),
      newCertificate: r.new_certificate_id ? { id: r.new_certificate_id, number: r.new_number } : null,
      progress: p && { hasAccess: p.hasAccess, lessonsDone: p.lessonsDone, lessonsTotal: p.lessonsTotal, assessments: p.assessments },
    });
  }
  return out;
}

module.exports = {
  renewalSettings,
  saveRenewalSettings,
  renewalAudit,
  optionRows,
  renewalWindow,
  renewedExpiry,
  renewalProgress,
  attemptRoundSince,
  completeRenewalsFor,
  renewalForStudent,
  startRenewal,
  cancelRenewal,
  renewalsForCertificate,
};
