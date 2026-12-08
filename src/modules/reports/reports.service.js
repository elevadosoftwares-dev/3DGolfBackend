// Admin reports. Every report takes a date range in the viewer's time zone and an optional
// course, and is limited to the viewer's courses when their role is limited to assigned
// courses. Each returns { summary, rows, ... } and has a CSV form (columns + rows).
const { query } = require("../../config/db");
const { STATUS_SQL, SERVED_PROGRESS_SQL } = require("../enrolments/common");

const COURSE_TITLE = `COALESCE((SELECT title FROM course_translations ct
  WHERE ct.course_id = c.id AND ct.language_code = c.fallback_language_code), c.slug)`;
const ASSESSMENT_TITLE = "a.title";
const fullName = (first, last) => [first, last].filter(Boolean).join(" ");
const num = (v) => Number(v ?? 0);
const rate = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null);

/**
 * Builds the shared parameters: $1 time zone, $2 from (date), $3 to (date, inclusive), then
 * the course filter. `inRange(col)` tests a timestamp against the range in that time zone.
 */
function context({ from, to, tz, courseId, courseIds }) {
  const values = [tz, from, to];
  const inRange = (col) =>
    `${col} >= ($2::date::timestamp AT TIME ZONE $1) AND ${col} < (($3::date + 1)::timestamp AT TIME ZONE $1)`;
  const courseFilter = (col) => {
    const parts = [];
    if (courseIds) {
      values.push(courseIds);
      parts.push(`${col} = ANY($${values.length}::uuid[])`);
    }
    if (courseId) {
      values.push(courseId);
      parts.push(`${col} = $${values.length}`);
    }
    return parts.length ? parts.join(" AND ") : "TRUE";
  };
  return { values, inRange, courseFilter };
}

const PERIOD = { day: "day", week: "week", month: "month" };
/** Bucket expression for a timestamp column in the viewer's time zone. */
const bucket = (col, groupBy) => `date_trunc('${PERIOD[groupBy]}', ${col} AT TIME ZONE $1)::date`;
/** Every bucket between from and to, so empty periods show as zero. */
const seriesSql = (groupBy) => `SELECT d::date AS period FROM generate_series(
  date_trunc('${PERIOD[groupBy]}', $2::date::timestamp), $3::date::timestamp, INTERVAL '1 ${PERIOD[groupBy]}') d`;

const iso = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);

// ---------------------------------------------------------------------------
// Registrations & enrolments
// ---------------------------------------------------------------------------
async function enrolments(opts) {
  const { groupBy, courseIds } = opts;
  const ctx = context(opts);
  const cf = ctx.courseFilter("e.course_id");
  const scoped = Boolean(courseIds || opts.courseId);
  // Sign-ups are not tied to a course: only shown when the report covers every course.
  const regSql = scoped
    ? "SELECT NULL::date AS period, 0 AS n WHERE FALSE"
    : `SELECT ${bucket("u.created_at", groupBy)} AS period, COUNT(*)::int AS n
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE r.name = 'student' AND u.anonymised_at IS NULL AND ${ctx.inRange("u.created_at")} GROUP BY 1`;

  const series = await query(
    `WITH s AS (${seriesSql(groupBy)}),
       reg AS (${regSql}),
       enr AS (SELECT ${bucket("e.granted_at", groupBy)} AS period, COUNT(*)::int AS n FROM enrolments e
               WHERE ${ctx.inRange("e.granted_at")} AND ${cf} GROUP BY 1),
       com AS (SELECT ${bucket("e.completed_at", groupBy)} AS period, COUNT(*)::int AS n FROM enrolments e
               WHERE e.completed_at IS NOT NULL AND ${ctx.inRange("e.completed_at")} AND ${cf} GROUP BY 1)
     SELECT to_char(s.period, 'YYYY-MM-DD') AS period, COALESCE(reg.n, 0) AS registrations, COALESCE(enr.n, 0) AS enrolments, COALESCE(com.n, 0) AS completions
     FROM s LEFT JOIN reg USING (period) LEFT JOIN enr USING (period) LEFT JOIN com USING (period)
     ORDER BY s.period`,
    ctx.values
  );

  const ctx2 = context(opts);
  const cf2 = ctx2.courseFilter("c.id");
  const byCourse = await query(
    `SELECT c.id, ${COURSE_TITLE} AS title,
       COUNT(e.id) FILTER (WHERE ${ctx2.inRange("e.granted_at")})::int AS new_enrolments,
       COUNT(e.id) FILTER (WHERE ${STATUS_SQL} = 'active')::int AS active,
       COUNT(e.id) FILTER (WHERE ${STATUS_SQL} = 'expired')::int AS expired,
       COUNT(e.id) FILTER (WHERE ${STATUS_SQL} = 'revoked')::int AS revoked,
       COUNT(e.id) FILTER (WHERE e.completed_at IS NOT NULL AND ${ctx2.inRange("e.completed_at")})::int AS completions,
       COUNT(e.id)::int AS total
     FROM courses c LEFT JOIN enrolments e ON e.course_id = c.id
     WHERE ${cf2} AND c.status <> 'draft'
     GROUP BY c.id ORDER BY new_enrolments DESC, total DESC, title`,
    ctx2.values
  );

  const s = series.rows;
  const sum = (k) => s.reduce((t, r) => t + num(r[k]), 0);
  return {
    summary: {
      registrations: scoped ? null : sum("registrations"),
      enrolments: sum("enrolments"),
      completions: sum("completions"),
      activeEnrolments: byCourse.rows.reduce((t, r) => t + r.active, 0),
    },
    series: s.map((r) => ({ period: iso(r.period), registrations: scoped ? null : num(r.registrations), enrolments: num(r.enrolments), completions: num(r.completions) })),
    rows: byCourse.rows.map((r) => ({
      courseId: r.id, course: r.title, newEnrolments: r.new_enrolments, completions: r.completions,
      active: r.active, expired: r.expired, revoked: r.revoked, total: r.total,
    })),
  };
}

// ---------------------------------------------------------------------------
// Completion & progress
// ---------------------------------------------------------------------------
async function progress(opts) {
  const ctx = context(opts);
  const cf = ctx.courseFilter("e.course_id");
  // Progress of every enrolment granted up to the end of the range.
  const { rows } = await query(
    `SELECT e.id, e.course_id, ${COURSE_TITLE} AS course_title, ${STATUS_SQL} AS status,
       e.completed_at, e.last_accessed_at, e.granted_at, e.expires_at,
       u.first_name, u.last_name, u.email, sv.total_lessons, sv.completed_lessons
     FROM enrolments e
     JOIN users u ON u.id = e.user_id
     LEFT JOIN user_preferences up ON up.user_id = u.id
     JOIN courses c ON c.id = e.course_id
     ${SERVED_PROGRESS_SQL}
     WHERE ${cf} AND e.granted_at < (($3::date + 1)::timestamp AT TIME ZONE $1)
       AND e.revoked_at IS NULL AND ($2::date IS NOT NULL)
     ORDER BY course_title, u.first_name, u.last_name`,
    ctx.values
  );

  const pct = (r) => (r.completed_at ? 100 : r.total_lessons ? Math.round((num(r.completed_lessons) / r.total_lessons) * 100) : 0);
  const stage = (r) => (r.completed_at ? "completed" : num(r.completed_lessons) > 0 ? "in_progress" : "not_started");

  const courses = new Map();
  for (const r of rows) {
    const c = courses.get(r.course_id) ?? { courseId: r.course_id, course: r.course_title, enrolments: 0, notStarted: 0, inProgress: 0, completed: 0, percentTotal: 0 };
    c.enrolments++;
    c.percentTotal += pct(r);
    c[{ completed: "completed", in_progress: "inProgress", not_started: "notStarted" }[stage(r)]]++;
    courses.set(r.course_id, c);
  }
  const byCourse = [...courses.values()].map(({ percentTotal, ...c }) => ({
    ...c, averageProgress: c.enrolments ? Math.round(percentTotal / c.enrolments) : 0, completionRate: rate(c.completed, c.enrolments),
  }));
  const total = (k) => byCourse.reduce((t, c) => t + c[k], 0);
  const all = total("enrolments");

  return {
    summary: {
      enrolments: all,
      completed: total("completed"),
      inProgress: total("inProgress"),
      notStarted: total("notStarted"),
      completionRate: rate(total("completed"), all),
      averageProgress: all ? Math.round(rows.reduce((t, r) => t + pct(r), 0) / all) : 0,
    },
    rows: byCourse,
    // One line per student, when a single course is chosen.
    students: opts.courseId
      ? rows.map((r) => ({
          enrolmentId: r.id, name: fullName(r.first_name, r.last_name), email: r.email, status: r.status,
          progress: pct(r), stage: stage(r), completedLessons: num(r.completed_lessons), totalLessons: num(r.total_lessons),
          completedAt: r.completed_at, lastAccessedAt: r.last_accessed_at, expiresAt: r.expires_at,
        }))
      : null,
  };
}

// ---------------------------------------------------------------------------
// Revenue & transactions
// ---------------------------------------------------------------------------
async function revenue(opts) {
  const { groupBy, courseIds } = opts;
  const ctx = context(opts);
  const cf = ctx.courseFilter("p.course_id");
  const base = `FROM payments p WHERE p.voided_at IS NULL AND ${ctx.inRange("p.paid_at")} AND ${cf}`;

  const [byCurrency, series, byCourse, byMethod, voided] = await Promise.all([
    query(
      `SELECT p.currency, COUNT(*) FILTER (WHERE p.method <> 'complimentary')::int AS transactions,
         COALESCE(SUM(p.amount_minor), 0)::bigint AS total,
         COALESCE(SUM(p.amount_minor) FILTER (WHERE p.purpose = 'course'), 0)::bigint AS courses,
         COALESCE(SUM(p.amount_minor) FILTER (WHERE p.purpose = 'retake_fee'), 0)::bigint AS retake_fees,
         COUNT(*) FILTER (WHERE p.method = 'online')::int AS online,
         COUNT(*) FILTER (WHERE p.method = 'complimentary')::int AS complimentary
       ${base} GROUP BY p.currency ORDER BY total DESC`,
      ctx.values
    ),
    query(
      `WITH s AS (${seriesSql(groupBy)}),
         t AS (SELECT ${bucket("p.paid_at", groupBy)} AS period, p.currency, SUM(p.amount_minor)::bigint AS total,
                 COUNT(*) FILTER (WHERE p.method <> 'complimentary')::int AS n ${base} GROUP BY 1, 2)
       SELECT to_char(s.period, 'YYYY-MM-DD') AS period, t.currency, COALESCE(t.total, 0) AS total, COALESCE(t.n, 0) AS n
       FROM s LEFT JOIN t USING (period) ORDER BY s.period, t.currency`,
      ctx.values
    ),
    query(
      `SELECT c.id, ${COURSE_TITLE} AS title, p.currency, COUNT(*) FILTER (WHERE p.method <> 'complimentary')::int AS transactions,
         COUNT(*) FILTER (WHERE p.method = 'complimentary')::int AS complimentary,
         COALESCE(SUM(p.amount_minor) FILTER (WHERE p.purpose = 'course'), 0)::bigint AS courses,
         COALESCE(SUM(p.amount_minor) FILTER (WHERE p.purpose = 'retake_fee'), 0)::bigint AS retake_fees,
         SUM(p.amount_minor)::bigint AS total
       FROM payments p JOIN courses c ON c.id = p.course_id
       WHERE p.voided_at IS NULL AND ${ctx.inRange("p.paid_at")} AND ${cf}
       GROUP BY c.id, p.currency ORDER BY total DESC, title`,
      ctx.values
    ),
    query(`SELECT p.method, p.currency, COUNT(*)::int AS n, SUM(p.amount_minor)::bigint AS total ${base} GROUP BY 1, 2 ORDER BY total DESC`, ctx.values),
    query(
      `SELECT p.currency, COUNT(*)::int AS n, SUM(p.amount_minor)::bigint AS total FROM payments p
       WHERE p.voided_at IS NOT NULL AND ${ctx.inRange("p.voided_at")} AND ${cf} GROUP BY 1`,
      ctx.values
    ),
  ]);

  // Online refunds belong to store orders, which can cover several courses: shown only
  // when the report covers every course.
  let refunds = null;
  if (!courseIds && !opts.courseId) {
    const r = await query(
      `SELECT o.currency, COUNT(*)::int AS n, SUM(o.refunded_minor)::bigint AS total FROM orders o
       WHERE o.refunded_minor > 0 AND o.refunded_at IS NOT NULL AND ${ctx.inRange("o.refunded_at")} GROUP BY 1`,
      [opts.tz, opts.from, opts.to]
    );
    refunds = r.rows.map((x) => ({ currency: x.currency, count: x.n, amountMinor: num(x.total) }));
  }

  return {
    summary: byCurrency.rows.map((r) => {
      const refunded = refunds?.find((x) => x.currency === r.currency)?.amountMinor ?? 0;
      return {
        currency: r.currency, transactions: r.transactions, complimentary: r.complimentary, online: r.online,
        totalMinor: num(r.total), coursesMinor: num(r.courses), retakeFeesMinor: num(r.retake_fees),
        refundedMinor: refunds ? refunded : null, netMinor: num(r.total) - refunded,
      };
    }),
    series: series.rows.map((r) => ({ period: iso(r.period), currency: r.currency, amountMinor: num(r.total), transactions: num(r.n) })),
    rows: byCourse.rows.map((r) => ({
      courseId: r.id, course: r.title, currency: r.currency, transactions: r.transactions, complimentary: r.complimentary,
      coursesMinor: num(r.courses), retakeFeesMinor: num(r.retake_fees), totalMinor: num(r.total),
    })),
    byMethod: byMethod.rows.map((r) => ({ method: r.method, currency: r.currency, count: r.n, amountMinor: num(r.total) })),
    voided: voided.rows.map((r) => ({ currency: r.currency, count: r.n, amountMinor: num(r.total) })),
    refunds,
  };
}

// ---------------------------------------------------------------------------
// Assessment attempts & pass rate
// ---------------------------------------------------------------------------
async function assessments(opts) {
  const ctx = context(opts);
  const cf = ctx.courseFilter("a.course_id");
  const { rows } = await query(
    `SELECT a.id, ${ASSESSMENT_TITLE} AS title, a.passing_score, c.id AS course_id, ${COURSE_TITLE} AS course_title,
       COUNT(t.id)::int AS attempts,
       COUNT(DISTINCT t.user_id)::int AS students,
       COUNT(t.id) FILTER (WHERE t.status = 'graded' AND t.passed)::int AS passed,
       COUNT(t.id) FILTER (WHERE t.status = 'graded' AND t.passed = FALSE)::int AS failed,
       COUNT(t.id) FILTER (WHERE t.status = 'pending_review')::int AS pending_review,
       COUNT(t.id) FILTER (WHERE t.is_retake)::int AS retakes,
       COUNT(t.id) FILTER (WHERE t.timed_out)::int AS timed_out,
       ROUND(AVG(t.score_percent) FILTER (WHERE t.status = 'graded'), 1) AS average_score,
       COUNT(DISTINCT t.user_id) FILTER (WHERE t.passed)::int AS students_passed
     FROM assessments a
     JOIN courses c ON c.id = a.course_id
     LEFT JOIN assessment_attempts t ON t.assessment_id = a.id AND t.submitted_at IS NOT NULL AND ${ctx.inRange("t.submitted_at")}
     WHERE ${cf} AND a.status <> 'draft'
     GROUP BY a.id, c.id
     ORDER BY attempts DESC, course_title, title`,
    ctx.values
  );
  const t = (k) => rows.reduce((s, r) => s + num(r[k]), 0);
  const graded = t("passed") + t("failed");
  return {
    summary: {
      attempts: t("attempts"), passed: t("passed"), failed: t("failed"), pendingReview: t("pending_review"),
      retakes: t("retakes"), passRate: rate(t("passed"), graded),
    },
    rows: rows.map((r) => ({
      assessmentId: r.id, assessment: r.title, courseId: r.course_id, course: r.course_title, passingScore: r.passing_score,
      attempts: r.attempts, students: r.students, passed: r.passed, failed: r.failed, pendingReview: r.pending_review,
      retakes: r.retakes, timedOut: r.timed_out, averageScore: r.average_score === null ? null : Number(r.average_score),
      passRate: rate(r.passed, r.passed + r.failed), studentsPassed: r.students_passed,
    })),
  };
}

// ---------------------------------------------------------------------------
// Retakes & overdue retake deadlines
// ---------------------------------------------------------------------------
async function retakes(opts) {
  const ctx = context(opts);
  const cf = ctx.courseFilter("a.course_id");
  const [summary, overdue] = await Promise.all([
    query(
      `SELECT COUNT(*)::int AS retakes,
         COUNT(*) FILTER (WHERE t.passed)::int AS passed,
         COUNT(*) FILTER (WHERE t.passed = FALSE)::int AS failed,
         COUNT(*) FILTER (WHERE t.retake_fee_status = 'paid')::int AS paid,
         COUNT(*) FILTER (WHERE t.retake_fee_status = 'waived')::int AS waived,
         COUNT(*) FILTER (WHERE t.retake_grant_id IS NOT NULL)::int AS granted
       FROM assessment_attempts t JOIN assessments a ON a.id = t.assessment_id
       WHERE t.is_retake AND ${ctx.inRange("t.started_at")} AND ${cf}`,
      ctx.values
    ),
    // Students who failed, have not passed since, and whose retake window has closed (or
    // closes within the range end) — whatever the date range, overdue is "as of now".
    query(
      `SELECT x.*, a.title AS assessment_title, a.max_attempts, a.retake_window_days, c.id AS course_id,
         ${COURSE_TITLE} AS course_title, u.first_name, u.last_name, u.email,
         x.first_fail_at + make_interval(days => a.retake_window_days) AS deadline
       FROM (
         SELECT t.assessment_id, t.user_id, COUNT(*)::int AS attempts_used,
           MIN(t.submitted_at) FILTER (WHERE t.status = 'graded' AND t.passed = FALSE) AS first_fail_at,
           MAX(t.submitted_at) AS last_attempt_at,
           MAX(t.score_percent) AS best_score,
           BOOL_OR(t.passed IS TRUE) AS passed, BOOL_OR(t.status <> 'graded') AS open
         FROM assessment_attempts t GROUP BY t.assessment_id, t.user_id
       ) x
       JOIN assessments a ON a.id = x.assessment_id
       JOIN courses c ON c.id = a.course_id
       JOIN users u ON u.id = x.user_id
       WHERE NOT x.passed AND NOT x.open AND x.first_fail_at IS NOT NULL AND a.retake_window_days IS NOT NULL
         AND x.first_fail_at + make_interval(days => a.retake_window_days) < NOW()
         AND (a.max_attempts IS NULL OR x.attempts_used < a.max_attempts)
         AND u.anonymised_at IS NULL AND ($2::date IS NOT NULL) AND ($3::date IS NOT NULL) AND $1::text IS NOT NULL
         AND ${cf}
       ORDER BY deadline DESC`,
      ctx.values
    ),
  ]);
  const s = summary.rows[0];
  return {
    summary: { ...s, passRate: rate(s.passed, s.passed + s.failed), overdue: overdue.rows.length },
    rows: overdue.rows.map((r) => ({
      userId: r.user_id, name: fullName(r.first_name, r.last_name), email: r.email,
      courseId: r.course_id, course: r.course_title, assessmentId: r.assessment_id, assessment: r.assessment_title,
      attemptsUsed: r.attempts_used, attemptsAllowed: r.max_attempts, bestScore: r.best_score === null ? null : Number(r.best_score),
      firstFailedAt: r.first_fail_at, deadline: r.deadline,
      daysOverdue: Math.floor((Date.now() - new Date(r.deadline).getTime()) / 86400000),
    })),
  };
}

// ---------------------------------------------------------------------------
// Certificates issued / revoked
// ---------------------------------------------------------------------------
async function certificates(opts) {
  const ctx = context(opts);
  const cf = ctx.courseFilter("ce.course_id");
  const [byCourse, revoked] = await Promise.all([
    query(
      `SELECT c.id, ${COURSE_TITLE} AS title,
         COUNT(*) FILTER (WHERE ${ctx.inRange("ce.issued_at")} AND ce.replaces_id IS NULL)::int AS issued,
         COUNT(*) FILTER (WHERE ${ctx.inRange("ce.issued_at")} AND ce.replaces_id IS NOT NULL)::int AS reissued,
         COUNT(*) FILTER (WHERE ${ctx.inRange("ce.issued_at")} AND ce.override)::int AS manual,
         COUNT(*) FILTER (WHERE ce.revoked_at IS NOT NULL AND ${ctx.inRange("ce.revoked_at")})::int AS revoked,
         COUNT(*) FILTER (WHERE ce.revoked_at IS NULL AND ce.superseded_at IS NULL
           AND (ce.expires_at IS NULL OR ce.expires_at > NOW()))::int AS valid_now
       FROM certificates ce JOIN courses c ON c.id = ce.course_id
       WHERE ${cf}
       GROUP BY c.id ORDER BY issued DESC, title`,
      ctx.values
    ),
    query(
      `SELECT ce.id, ce.number, ce.issued_at, ce.revoked_at, ce.revoke_reason, ${COURSE_TITLE} AS course_title,
         u.first_name, u.last_name, u.email, rb.first_name AS by_first, rb.last_name AS by_last
       FROM certificates ce JOIN courses c ON c.id = ce.course_id JOIN users u ON u.id = ce.user_id
       LEFT JOIN users rb ON rb.id = ce.revoked_by
       WHERE ce.revoked_at IS NOT NULL AND ${ctx.inRange("ce.revoked_at")} AND ${cf}
       ORDER BY ce.revoked_at DESC LIMIT 500`,
      ctx.values
    ),
  ]);
  const t = (k) => byCourse.rows.reduce((s, r) => s + r[k], 0);
  return {
    summary: { issued: t("issued"), reissued: t("reissued"), manual: t("manual"), revoked: t("revoked"), validNow: t("valid_now") },
    rows: byCourse.rows.map((r) => ({
      courseId: r.id, course: r.title, issued: r.issued, reissued: r.reissued, manual: r.manual, revoked: r.revoked, validNow: r.valid_now,
    })),
    revoked: revoked.rows.map((r) => ({
      certificateId: r.id, number: r.number, name: fullName(r.first_name, r.last_name), email: r.email, course: r.course_title,
      issuedAt: r.issued_at, revokedAt: r.revoked_at, reason: r.revoke_reason, revokedBy: fullName(r.by_first, r.by_last) || null,
    })),
  };
}

// ---------------------------------------------------------------------------
// Instructor / staff activity
// ---------------------------------------------------------------------------
const AREA_SQL = `CASE
  WHEN split_part(l.action, '.', 1) IN ('course', 'lesson', 'module', 'media', 'faq', 'language', 'app_text') THEN 'content'
  WHEN split_part(l.action, '.', 1) IN ('assessment', 'question', 'question_bank') THEN 'assessments'
  WHEN split_part(l.action, '.', 1) IN ('attempt', 'retake') THEN 'grading'
  WHEN split_part(l.action, '.', 1) IN ('enrolment', 'payment', 'order', 'coupon') THEN 'enrolments'
  WHEN split_part(l.action, '.', 1) IN ('certificate', 'certificate_template', 'certificate_settings') THEN 'certificates'
  WHEN split_part(l.action, '.', 1) = 'support' THEN 'support'
  WHEN split_part(l.action, '.', 1) = 'announcement' THEN 'announcements'
  ELSE 'other' END`;

async function staffActivity(opts, viewer) {
  const values = [opts.tz, opts.from, opts.to];
  const inRange = (col) =>
    `${col} >= ($2::date::timestamp AT TIME ZONE $1) AND ${col} < (($3::date + 1)::timestamp AT TIME ZONE $1)`;
  // Staff limited to assigned courses see their own activity only.
  let who = "TRUE";
  if (opts.courseIds) {
    values.push(viewer.id);
    who = `u.id = $${values.length}`;
  } else if (opts.userId) {
    values.push(opts.userId);
    who = `u.id = $${values.length}`;
  }
  const { rows } = await query(
    `SELECT u.id, u.first_name, u.last_name, u.email, r.name AS role, r.label AS role_name,
       COALESCE(act.actions, 0) AS actions, act.last_at, act.areas,
       COALESCE(gr.graded, 0) AS graded, COALESCE(sp.replies, 0) AS replies,
       (SELECT COUNT(*)::int FROM course_staff cs WHERE cs.user_id = u.id) AS courses
     FROM users u JOIN roles r ON r.id = u.role_id
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS actions, MAX(l.created_at) AS last_at,
         jsonb_object_agg(area, n) AS areas
       FROM (SELECT ${AREA_SQL} AS area, COUNT(*)::int AS n, MAX(l.created_at) AS created_at
             FROM audit_logs l WHERE l.actor_id = u.id AND ${inRange("l.created_at")} GROUP BY 1) l
     ) act ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS graded FROM assessment_attempts t
       WHERE t.graded_by = u.id AND t.graded_at IS NOT NULL AND ${inRange("t.graded_at")}
     ) gr ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS replies FROM support_messages m
       WHERE m.author_id = u.id AND m.from_staff AND NOT m.internal AND ${inRange("m.created_at")}
     ) sp ON TRUE
     WHERE r.name <> 'student' AND u.anonymised_at IS NULL AND ${who}
     ORDER BY actions DESC, graded DESC, u.first_name, u.last_name`,
    values
  );
  // act.actions sums the grouped rows' counts, not the number of groups.
  const out = rows.map((r) => {
    const areas = r.areas ?? {};
    const actions = Object.values(areas).reduce((s, n) => s + num(n), 0);
    return {
      userId: r.id, name: fullName(r.first_name, r.last_name), email: r.email, role: r.role, roleName: r.role_name,
      assignedCourses: r.courses, actions, graded: num(r.graded), supportReplies: num(r.replies),
      content: num(areas.content), assessments: num(areas.assessments), grading: num(areas.grading),
      enrolments: num(areas.enrolments), certificates: num(areas.certificates), support: num(areas.support),
      announcements: num(areas.announcements), other: num(areas.other), lastActiveAt: r.last_at,
    };
  });
  return {
    summary: {
      staff: out.length,
      active: out.filter((r) => r.actions > 0 || r.graded > 0).length,
      actions: out.reduce((s, r) => s + r.actions, 0),
      graded: out.reduce((s, r) => s + r.graded, 0),
      supportReplies: out.reduce((s, r) => s + r.supportReplies, 0),
    },
    rows: out,
  };
}

// ---------------------------------------------------------------------------
// CSV layouts
// ---------------------------------------------------------------------------
const money = (minor) => (minor === null || minor === undefined ? "" : (Number(minor) / 100).toFixed(2));
const date = (d) => (d ? new Date(d).toISOString() : "");

const CSV = {
  enrolments: (r) => [
    ["Course", "New enrolments", "Completions", "Active", "Expired", "Revoked", "All enrolments"],
    ...r.rows.map((x) => [x.course, x.newEnrolments, x.completions, x.active, x.expired, x.revoked, x.total]),
    [],
    ["Period", "Registrations", "Enrolments", "Completions"],
    ...r.series.map((x) => [x.period, x.registrations ?? "", x.enrolments, x.completions]),
  ],
  progress: (r) =>
    r.students
      ? [
          ["Student", "Email", "Status", "Progress %", "Lessons done", "Lessons", "Completed at", "Last active", "Access ends"],
          ...r.students.map((x) => [x.name, x.email, x.status, x.progress, x.completedLessons, x.totalLessons, date(x.completedAt), date(x.lastAccessedAt), date(x.expiresAt)]),
        ]
      : [
          ["Course", "Enrolments", "Not started", "In progress", "Completed", "Completion rate %", "Average progress %"],
          ...r.rows.map((x) => [x.course, x.enrolments, x.notStarted, x.inProgress, x.completed, x.completionRate ?? "", x.averageProgress]),
        ],
  revenue: (r) => [
    ["Course", "Currency", "Transactions", "Complimentary", "Course fees", "Retake fees", "Total"],
    ...r.rows.map((x) => [x.course, x.currency, x.transactions, x.complimentary, money(x.coursesMinor), money(x.retakeFeesMinor), money(x.totalMinor)]),
    [],
    ["Currency", "Transactions", "Total", "Refunded", "Net"],
    ...r.summary.map((x) => [x.currency, x.transactions, money(x.totalMinor), money(x.refundedMinor), money(x.netMinor)]),
  ],
  assessments: (r) => [
    ["Course", "Assessment", "Pass mark %", "Attempts", "Students", "Passed", "Failed", "Pass rate %", "Average score %", "Awaiting grading", "Retakes", "Timed out"],
    ...r.rows.map((x) => [x.course, x.assessment, x.passingScore, x.attempts, x.students, x.passed, x.failed, x.passRate ?? "", x.averageScore ?? "", x.pendingReview, x.retakes, x.timedOut]),
  ],
  retakes: (r) => [
    ["Student", "Email", "Course", "Assessment", "Attempts used", "Attempts allowed", "Best score %", "First failed", "Retake deadline", "Days overdue"],
    ...r.rows.map((x) => [x.name, x.email, x.course, x.assessment, x.attemptsUsed, x.attemptsAllowed ?? "Unlimited", x.bestScore ?? "", date(x.firstFailedAt), date(x.deadline), x.daysOverdue]),
  ],
  certificates: (r) => [
    ["Course", "Issued", "Reissued", "Issued manually", "Revoked", "Valid now"],
    ...r.rows.map((x) => [x.course, x.issued, x.reissued, x.manual, x.revoked, x.validNow]),
    [],
    ["Revoked certificate", "Student", "Email", "Course", "Issued", "Revoked", "Revoked by", "Reason"],
    ...r.revoked.map((x) => [x.number, x.name, x.email, x.course, date(x.issuedAt), date(x.revokedAt), x.revokedBy ?? "", x.reason ?? ""]),
  ],
  staff: (r) => [
    ["Name", "Email", "Role", "Assigned courses", "Actions", "Attempts graded", "Support replies", "Content", "Assessments", "Grading", "Enrolments", "Certificates", "Support", "Announcements", "Other", "Last active"],
    ...r.rows.map((x) => [x.name, x.email, x.roleName ?? x.role, x.assignedCourses, x.actions, x.graded, x.supportReplies, x.content, x.assessments, x.grading, x.enrolments, x.certificates, x.support, x.announcements, x.other, date(x.lastActiveAt)]),
  ],
};

const REPORTS = { enrolments, progress, revenue, assessments, retakes, certificates, staff: staffActivity };

module.exports = { REPORTS, CSV };
