const { query } = require("../../config/db");
const { getRolePermissions } = require("../../middleware/authorize");

const ACTIVE_ENROLMENT = "e.revoked_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > NOW())";
const COURSE_TITLE = `COALESCE((SELECT title FROM course_translations ct
  WHERE ct.course_id = c.id AND ct.language_code = c.fallback_language_code), c.slug)`;

/** Daily buckets in the viewer's time zone for the last `days` days, today included. */
const DAYS_SQL = `SELECT d::date AS day FROM generate_series(
  (NOW() AT TIME ZONE $1)::date - ($2::int - 1), (NOW() AT TIME ZONE $1)::date, INTERVAL '1 day') d`;

async function permissionsOf(user) {
  if (user.role === "admin") return { has: () => true };
  const set = await getRolePermissions(user.role);
  return { has: (k) => set.has(k) };
}

const num = (v) => Number(v ?? 0);

/**
 * SQL condition limiting `column` to the viewer's courses (TRUE when not limited). The ids
 * come from course_staff (uuids from the database), so they are safe to inline.
 */
const inCourses = (column, courseIds) =>
  courseIds ? `${column} = ANY('{${courseIds.join(",")}}'::uuid[])` : "TRUE";

async function courses(ids) {
  const { rows } = await query(
    `SELECT COUNT(*) FILTER (WHERE status = 'published')::int AS published,
            COUNT(*) FILTER (WHERE status = 'draft')::int AS draft,
            COUNT(*) FILTER (WHERE status = 'archived')::int AS archived
     FROM courses WHERE ${inCourses("id", ids)}`
  );
  return rows[0];
}

async function students(days, ids) {
  const { rows } = await query(
    `SELECT COUNT(*) FILTER (WHERE u.status = 'active')::int AS active,
            COUNT(*) FILTER (WHERE u.created_at >= NOW() - make_interval(days => $1))::int AS new,
            COUNT(*) FILTER (WHERE u.created_at >= NOW() - make_interval(days => $1 * 2)
                             AND u.created_at < NOW() - make_interval(days => $1))::int AS previous
     FROM users u JOIN roles r ON r.id = u.role_id AND r.name = 'student'
     WHERE ${ids ? `EXISTS (SELECT 1 FROM enrolments e WHERE e.user_id = u.id AND ${inCourses("e.course_id", ids)})` : "TRUE"}`,
    [days]
  );
  return rows[0];
}

async function enrolments(days, tz, ids) {
  const scoped = inCourses("e.course_id", ids);
  const [totals, series, top] = await Promise.all([
    query(
      `SELECT COUNT(*) FILTER (WHERE ${ACTIVE_ENROLMENT})::int AS active,
              COUNT(*) FILTER (WHERE e.granted_at >= NOW() - make_interval(days => $1))::int AS new,
              COUNT(*) FILTER (WHERE e.granted_at >= NOW() - make_interval(days => $1 * 2)
                               AND e.granted_at < NOW() - make_interval(days => $1))::int AS previous,
              COUNT(*) FILTER (WHERE e.completed_at >= NOW() - make_interval(days => $1))::int AS completed,
              COUNT(*) FILTER (WHERE e.completed_at >= NOW() - make_interval(days => $1 * 2)
                               AND e.completed_at < NOW() - make_interval(days => $1))::int AS previous_completed,
              COUNT(*) FILTER (WHERE ${ACTIVE_ENROLMENT} AND e.expires_at <= NOW() + INTERVAL '14 days')::int AS expiring_soon
       FROM enrolments e WHERE ${scoped}`,
      [days]
    ),
    query(
      `WITH days AS (${DAYS_SQL})
       SELECT to_char(days.day, 'YYYY-MM-DD') AS date,
         (SELECT COUNT(*) FROM enrolments e WHERE ${scoped} AND (e.granted_at AT TIME ZONE $1)::date = days.day)::int AS enrolments,
         (SELECT COUNT(*) FROM enrolments e WHERE ${scoped} AND (e.completed_at AT TIME ZONE $1)::date = days.day)::int AS completions
       FROM days ORDER BY days.day`,
      [tz, days]
    ),
    query(
      `SELECT c.id, ${COURSE_TITLE} AS title, c.status,
              COUNT(e.id) FILTER (WHERE ${ACTIVE_ENROLMENT})::int AS active,
              COUNT(e.id)::int AS total,
              COUNT(e.id) FILTER (WHERE e.completed_at IS NOT NULL)::int AS completed
       FROM courses c LEFT JOIN enrolments e ON e.course_id = c.id AND e.revoked_at IS NULL
       WHERE c.status <> 'draft' AND ${inCourses("c.id", ids)}
       GROUP BY c.id
       HAVING COUNT(e.id) > 0
       ORDER BY active DESC, total DESC, title
       LIMIT 5`
    ),
  ]);
  const t = totals.rows[0];
  return {
    active: t.active,
    new: t.new,
    previous: t.previous,
    completed: t.completed,
    previousCompleted: t.previous_completed,
    expiringSoon: t.expiring_soon,
    series: series.rows,
    topCourses: top.rows.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      active: r.active,
      total: r.total,
      completed: r.completed,
      completionRate: r.total ? Math.round((r.completed / r.total) * 100) : 0,
    })),
  };
}

async function assessments(days, ids) {
  const { rows } = await query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending_review')::int AS pending_review,
            COUNT(*) FILTER (WHERE status = 'graded' AND submitted_at >= NOW() - make_interval(days => $1))::int AS graded,
            COUNT(*) FILTER (WHERE status = 'graded' AND passed AND submitted_at >= NOW() - make_interval(days => $1))::int AS passed,
            COUNT(*) FILTER (WHERE status = 'graded' AND submitted_at >= NOW() - make_interval(days => $1 * 2)
                             AND submitted_at < NOW() - make_interval(days => $1))::int AS previous_graded,
            COUNT(*) FILTER (WHERE status = 'graded' AND passed AND submitted_at >= NOW() - make_interval(days => $1 * 2)
                             AND submitted_at < NOW() - make_interval(days => $1))::int AS previous_passed
     FROM assessment_attempts t
     WHERE ${ids ? `EXISTS (SELECT 1 FROM assessments a WHERE a.id = t.assessment_id AND ${inCourses("a.course_id", ids)})` : "TRUE"}`,
    [days]
  );
  const r = rows[0];
  const rate = (p, g) => (g ? Math.round((p / g) * 100) : null);
  return {
    pendingReview: r.pending_review,
    attempts: r.graded,
    passRate: rate(r.passed, r.graded),
    previousPassRate: rate(r.previous_passed, r.previous_graded),
  };
}

async function payments(days, tz, ids) {
  const { rows } = await query(
    `SELECT currency,
            COALESCE(SUM(amount_minor) FILTER (WHERE paid_at >= NOW() - make_interval(days => $1)), 0)::bigint AS amount,
            COUNT(*) FILTER (WHERE paid_at >= NOW() - make_interval(days => $1) AND amount_minor > 0)::int AS count,
            COALESCE(SUM(amount_minor) FILTER (WHERE paid_at >= NOW() - make_interval(days => $1 * 2)
                                               AND paid_at < NOW() - make_interval(days => $1)), 0)::bigint AS previous
     FROM payments WHERE voided_at IS NULL AND paid_at >= NOW() - make_interval(days => $1 * 2) AND ${inCourses("course_id", ids)}
     GROUP BY currency ORDER BY amount DESC, currency`,
    [days]
  );
  const totals = rows
    .map((r) => ({ currency: r.currency, amountMinor: num(r.amount), count: r.count, previousMinor: num(r.previous) }))
    .filter((r) => r.amountMinor > 0 || r.previousMinor > 0);
  const main = totals[0]?.currency ?? null;
  let series = [];
  if (main) {
    const s = await query(
      `WITH days AS (${DAYS_SQL})
       SELECT to_char(days.day, 'YYYY-MM-DD') AS date,
         COALESCE((SELECT SUM(amount_minor) FROM payments p WHERE p.voided_at IS NULL AND p.currency = $3 AND ${inCourses("p.course_id", ids)}
                   AND (p.paid_at AT TIME ZONE $1)::date = days.day), 0)::bigint AS amount
       FROM days ORDER BY days.day`,
      [tz, days, main]
    );
    series = s.rows.map((r) => ({ date: r.date, amountMinor: num(r.amount) }));
  }
  return { totals, currency: main, series };
}

async function certificates(days, ids) {
  const { rows } = await query(
    `SELECT COUNT(*) FILTER (WHERE issued_at >= NOW() - make_interval(days => $1))::int AS issued,
            COUNT(*) FILTER (WHERE issued_at >= NOW() - make_interval(days => $1 * 2)
                             AND issued_at < NOW() - make_interval(days => $1))::int AS previous,
            COUNT(*) FILTER (WHERE status = 'active' AND (expires_at IS NULL OR expires_at > NOW()))::int AS valid,
            COUNT(*) FILTER (WHERE status = 'active' AND expires_at > NOW() AND expires_at <= NOW() + INTERVAL '60 days')::int AS expiring_soon,
            (SELECT COUNT(*) FROM certificate_renewal_requests rr JOIN certificates k ON k.id = rr.certificate_id
              WHERE rr.status = 'open' AND ${inCourses("k.course_id", ids)})::int AS renewal_requests
     FROM certificates WHERE ${inCourses("course_id", ids)}`,
    [days]
  );
  const r = rows[0];
  return { issued: r.issued, previous: r.previous, valid: r.valid, expiringSoon: r.expiring_soon, renewalRequests: r.renewal_requests };
}

async function emails(days) {
  const { rows } = await query(
    `SELECT COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
            COUNT(*) FILTER (WHERE status IN ('queued', 'sending'))::int AS waiting,
            COUNT(*) FILTER (WHERE status = 'sent' AND sent_at >= NOW() - make_interval(days => $1))::int AS sent
     FROM notifications WHERE NOT is_test`,
    [days]
  );
  return rows[0];
}

async function activity() {
  const { rows } = await query(
    `SELECT a.id, a.action, a.entity_type, a.entity_id, a.created_at, a.actor_id,
            NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS actor_name
     FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
     ORDER BY a.created_at DESC, a.id DESC LIMIT 8`
  );
  return rows.map((r) => ({
    id: String(r.id),
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id,
    actorId: r.actor_id,
    actorName: r.actor_name,
    createdAt: r.created_at,
  }));
}

/** Open support requests (Phase 8), for staff who handle them. */
async function supportSummary(user, ids, can) {
  if (!can.has("support.manage")) return null;
  const scoped = ids ? inCourses("course_id", ids) : "TRUE";
  const { rows } = await query(
    `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open,
            COUNT(*) FILTER (WHERE status = 'open' AND assigned_to IS NULL)::int AS unassigned,
            COUNT(*) FILTER (WHERE status = 'open' AND assigned_to = $1)::int AS mine,
            COUNT(*) FILTER (WHERE status = 'open' AND last_message_at < NOW() - INTERVAL '24 hours')::int AS waiting_long
     FROM support_tickets WHERE ${scoped}`,
    [user.id]
  );
  const r = rows[0];
  return { open: r.open, unassigned: r.unassigned, mine: r.mine, waitingOver24h: r.waiting_long };
}

/**
 * Everything the dashboard shows, limited to what the viewer may see: a section is
 * `null` when the viewer lacks its permission.
 */
async function dashboard(user, { days, tz, courseIds = null }) {
  const can = await permissionsOf(user);
  const ids = courseIds;
  const run = (permission, fn) => (permission === true || can.has(permission) ? fn() : Promise.resolve(null));
  const [c, s, e, a, p, cert, mail, act] = await Promise.all([
    run("courses.read", () => courses(ids)),
    run(can.has("users.read") || can.has("enrolments.read"), () => students(days, ids)),
    run("enrolments.read", () => enrolments(days, tz, ids)),
    run("assessments.read", () => assessments(days, ids)),
    run("payments.read", () => payments(days, tz, ids)),
    run("certificates.read", () => certificates(days, ids)),
    run("notifications.read", () => emails(days)),
    run("audit.read", activity),
  ]);
  return {
    days,
    timeZone: tz,
    // Limited to the viewer's assigned courses (instructors).
    limitedToAssignedCourses: Boolean(ids),
    support: await supportSummary(user, ids, can),
    generatedAt: new Date().toISOString(),
    courses: c,
    students: s,
    enrolments: e,
    assessments: a,
    payments: p,
    certificates: cert,
    emails: mail,
    activity: act,
  };
}

module.exports = { dashboard };
