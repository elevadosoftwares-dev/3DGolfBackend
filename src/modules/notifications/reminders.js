// Time-based emails: course access and certificates ending, retakes opening and retake
// deadlines. Runs every NOTIFICATION_REMINDER_MINUTES (or from `npm run notifications:run`).
// Each reminder has a dedupe key, so running the check often (or on two servers) never sends
// the same reminder twice. Reminders that were due while nothing ran are still sent if the
// moment passed less than CATCH_UP_DAYS ago.
const { withTransaction } = require("../../config/db");
const env = require("../../config/env");
const { loadEligibility } = require("../assessments/common");
const { enqueue, fmt, loadSettings } = require("./queue");
const notify = require("./notify");

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const CATCH_UP_DAYS = 3;
/** Any constant works: two servers checking at once both ask for this lock, only one gets it. */
const LOCK_KEY = 7_000_001;

const epoch = (d) => Math.floor(new Date(d).getTime() / 1000);
const daysUntil = (d, now) => Math.max(1, Math.ceil((new Date(d).getTime() - now.getTime()) / DAY_MS));

/**
 * The reminder that is due for something ending at `end`: the smallest "N days before" whose
 * moment has passed. Null when none has, or when the thing started inside that window (a
 * course bought 2 days before it ends doesn't need a "3 days left" email).
 */
function dueStep(steps, end, startedAt, now) {
  const left = new Date(end).getTime() - now.getTime();
  const n = [...steps].sort((a, b) => a - b).find((d) => left <= d * DAY_MS);
  if (n === undefined) return null;
  if (startedAt && new Date(startedAt).getTime() > new Date(end).getTime() - n * DAY_MS) return null;
  return n;
}

async function courseReminders(db, settings, now) {
  let queued = 0;
  const maxDays = Math.max(0, ...settings.course_expiry_days);
  const { rows } = await db.query(
    `SELECT e.id FROM enrolments e JOIN users u ON u.id = e.user_id JOIN roles r ON r.id = u.role_id AND r.name = 'student'
     WHERE e.revoked_at IS NULL AND e.completed_at IS NULL AND e.expires_at IS NOT NULL
       AND e.expires_at > $1::timestamptz - make_interval(days => $2) AND e.expires_at <= $1::timestamptz + make_interval(days => $3)`,
    [now, CATCH_UP_DAYS, maxDays]
  );
  for (const { id } of rows) {
    const e = await notify.enrolmentById(db, id);
    const link = notify.courseLink(e.course_id);
    if (new Date(e.expires_at) > now) {
      const n = dueStep(settings.course_expiry_days, e.expires_at, e.granted_at, now);
      if (n === null) continue;
      const r = await enqueue(db, {
        templateKey: "course_expiring", userId: e.user_id, relatedType: "enrolment", relatedId: e.id,
        dedupeKey: `course_expiring:${e.id}:${epoch(e.expires_at)}:${n}`,
        data: {
          courseTitle: e.course_title, accessEnds: fmt.date(e.expires_at), daysLeft: String(daysUntil(e.expires_at, now)),
          lessonsLeft: String(Math.max(0, e.total_lessons - e.completed_lessons)), courseLink: link,
        },
      });
      if (r) queued++;
    } else {
      const r = await enqueue(db, {
        templateKey: "course_expired", userId: e.user_id, relatedType: "enrolment", relatedId: e.id,
        dedupeKey: `course_expired:${e.id}:${epoch(e.expires_at)}`,
        data: { courseTitle: e.course_title, accessEnded: fmt.date(e.expires_at), courseLink: link },
      });
      if (r) queued++;
    }
  }
  return queued;
}

async function certificateReminders(db, settings, now) {
  let queued = 0;
  const maxDays = Math.max(0, ...settings.certificate_expiry_days);
  const { rows } = await db.query(
    `SELECT c.* FROM certificates c
     WHERE c.status = 'active' AND c.expires_at IS NOT NULL
       AND c.expires_at > $1::timestamptz - make_interval(days => $2) AND c.expires_at <= $1::timestamptz + make_interval(days => $3)
       AND NOT EXISTS (SELECT 1 FROM certificate_renewal_requests rr WHERE rr.certificate_id = c.id AND rr.status = 'open')`,
    [now, CATCH_UP_DAYS, maxDays]
  );
  for (const c of rows) {
    const base = {
      credentialName: c.content.credentialName, certificateNumber: c.number, expiresOn: fmt.date(c.expires_at),
      renewalLink: await notify.renewalLink(db, c),
    };
    let r;
    if (new Date(c.expires_at) > now) {
      const n = dueStep(settings.certificate_expiry_days, c.expires_at, c.issued_at, now);
      if (n === null) continue;
      r = await enqueue(db, {
        templateKey: "certificate_expiring", userId: c.user_id, relatedType: "certificate", relatedId: c.id,
        dedupeKey: `certificate_expiring:${c.id}:${n}`, data: { ...base, daysLeft: String(daysUntil(c.expires_at, now)) },
      });
    } else {
      r = await enqueue(db, {
        templateKey: "certificate_expired", userId: c.user_id, relatedType: "certificate", relatedId: c.id,
        dedupeKey: `certificate_expired:${c.id}`, data: base,
      });
    }
    if (r) queued++;
  }
  return queued;
}

/** A failed attempt whose result the student can't see yet must not be hinted at. */
const resultHidden = (a) => a.result_visibility === "none" && !a.results_released_at;

async function retakeReminders(db, settings, now) {
  let queued = 0;
  const maxDays = Math.max(0, ...settings.retake_deadline_days);
  // Students who failed an assessment (and haven't passed it) where a waiting period may just
  // have ended or a retake deadline is near.
  const { rows } = await db.query(
    `SELECT t.assessment_id, t.user_id FROM (
       SELECT at.assessment_id, at.user_id, MAX(at.submitted_at) AS last_at,
         MIN(at.submitted_at) FILTER (WHERE at.status = 'graded' AND at.passed = FALSE) AS first_fail_at,
         BOOL_OR(at.passed IS TRUE) AS passed, BOOL_OR(at.status <> 'graded') AS open
       FROM assessment_attempts at GROUP BY at.assessment_id, at.user_id) t
     JOIN assessments a ON a.id = t.assessment_id AND a.status = 'published'
     WHERE NOT t.passed AND NOT t.open AND t.first_fail_at IS NOT NULL AND (
       (a.retake_wait_hours IS NOT NULL AND t.last_at + make_interval(hours => a.retake_wait_hours) BETWEEN $1::timestamptz - make_interval(days => $2) AND $1::timestamptz)
       OR (a.retake_window_days IS NOT NULL AND t.first_fail_at + make_interval(days => a.retake_window_days) BETWEEN $1::timestamptz AND $1::timestamptz + make_interval(days => $3)))`,
    [now, CATCH_UP_DAYS, maxDays]
  );
  for (const { assessment_id: assessmentId, user_id: userId } of rows) {
    const assessment = (await db.query("SELECT * FROM assessments WHERE id = $1", [assessmentId])).rows[0];
    const { attempts, grant, result, enrolment } = await loadEligibility(db, assessment, userId);
    const submitted = attempts.filter((a) => a.status !== "in_progress");
    const last = submitted[submitted.length - 1];
    if (!last || last.passed !== false || resultHidden(last) || !enrolment) continue;

    const e = await notify.enrolmentById(db, enrolment.id);
    const common = {
      courseTitle: e?.course_title ?? "",
      assessmentTitle: fmt.translated(assessment, "title"),
      assessmentLink: notify.assessmentLink(assessment.course_id, assessment.id),
    };
    const deadlineText = result.retakeDeadline ? fmt.date(result.retakeDeadline) : fmt.phrase("noDeadline");

    if (result.status === "retake_available" && assessment.retake_wait_hours) {
      const opened = new Date(last.submitted_at).getTime() + assessment.retake_wait_hours * HOUR_MS;
      if (opened <= now.getTime() && now.getTime() - opened <= CATCH_UP_DAYS * DAY_MS) {
        const left = result.attemptsAllowed === null ? fmt.phrase("unlimited") : String(Math.max(result.attemptsAllowed - result.attemptsUsed, grant ? 1 : 0));
        const r = await enqueue(db, {
          templateKey: "retake_available", userId, relatedType: "assessment", relatedId: assessment.id,
          dedupeKey: `retake_available:${last.id}`,
          data: { ...common, retakeDeadline: deadlineText, attemptsLeft: left },
        });
        if (r) queued++;
      }
    }

    if (result.retakeDeadline && ["retake_available", "waiting", "fee_required"].includes(result.status) && result.retakeDeadline > now) {
      const n = dueStep(settings.retake_deadline_days, result.retakeDeadline, null, now);
      if (n !== null) {
        const r = await enqueue(db, {
          templateKey: "retake_deadline", userId, relatedType: "assessment", relatedId: assessment.id,
          dedupeKey: `retake_deadline:${assessment.id}:${userId}:${epoch(result.retakeDeadline)}:${n}`,
          data: { ...common, retakeDeadline: deadlineText, daysLeft: String(daysUntil(result.retakeDeadline, now)) },
        });
        if (r) queued++;
      }
    }
  }
  return queued;
}

/** "2026-W51": the ISO week of a moment (UTC), so each student gets one progress email a week. */
function isoWeek(now) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/**
 * Weekly learning progress, for students who turned it on: one email listing every course
 * they are still taking. Only students with the setting on are looked at.
 */
async function progressEmails(db, now) {
  const week = isoWeek(now);
  const { rows } = await db.query(
    `${notify.ENROLMENT_SQL}
     JOIN users u ON u.id = e.user_id
     JOIN roles r ON r.id = u.role_id AND r.name = 'student'
     WHERE up.email_notifications AND up.email_learning_progress AND u.status = 'active' AND u.anonymised_at IS NULL
       AND e.revoked_at IS NULL AND e.completed_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > $1::timestamptz)
       AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.dedupe_key = 'learning_progress:' || e.user_id || ':' || $2::text)
     ORDER BY e.user_id, e.granted_at`,
    [now, week]
  );
  const byUser = new Map();
  for (const e of rows) {
    if (!byUser.has(e.user_id)) byUser.set(e.user_id, []);
    byUser.get(e.user_id).push(e);
  }
  let queued = 0;
  for (const [userId, list] of byUser) {
    const r = await enqueue(db, {
      templateKey: "learning_progress", userId, relatedType: "user", relatedId: userId,
      dedupeKey: `learning_progress:${userId}:${week}`,
      data: {
        progressSummary: (ctx) => list.map((e) => `• ${notify.progressLine(e)(ctx)}`).join("\n"),
        coursesLink: `${env.USER_APP_URL}/courses`,
      },
    });
    if (r) queued++;
  }
  return queued;
}

/**
 * Queues every reminder that is due. Only one server runs it at a time.
 * @returns {Promise<{ ran: boolean, courses?: number, certificates?: number, retakes?: number, progress?: number }>}
 */
async function runReminders(now = new Date()) {
  return withTransaction(async (db) => {
    const { rows } = await db.query("SELECT pg_try_advisory_xact_lock($1) AS locked", [LOCK_KEY]);
    if (!rows[0].locked) return { ran: false };
    const settings = await loadSettings(db);
    const out = {
      ran: true,
      courses: await courseReminders(db, settings, now),
      certificates: await certificateReminders(db, settings, now),
      retakes: await retakeReminders(db, settings, now),
      progress: await progressEmails(db, now),
    };
    await db.query("UPDATE notification_settings SET reminders_ran_at = NOW()");
    return out;
  });
}

module.exports = { runReminders, dueStep, isoWeek };
