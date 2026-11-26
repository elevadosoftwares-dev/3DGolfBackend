// Helpers shared by the admin enrolment API and the student learning API.
const { AppError, notFound } = require("../../lib/errors");

/** SQL expression for the derived enrolment status (alias `e`). */
const STATUS_SQL = `CASE WHEN e.revoked_at IS NOT NULL THEN 'revoked'
  WHEN e.expires_at IS NOT NULL AND e.expires_at <= NOW() THEN 'expired'
  ELSE 'active' END`;

/**
 * Lateral join giving the published version a student is served (alias `sv`): their
 * preferred language if it is live, otherwise the course's fallback language, plus the
 * lesson count of that version and how many of those lessons the student completed.
 * Needs `e` (enrolment), `c` (course) and `up` (user_preferences) in scope.
 */
const SERVED_PROGRESS_SQL = `LEFT JOIN LATERAL (
  SELECT v.id AS version_id, v.language_code, v.snapshot->>'title' AS title,
    (SELECT COUNT(*)::int FROM jsonb_array_elements(v.snapshot->'modules') m,
       jsonb_array_elements(m->'lessons') l) AS total_lessons,
    (SELECT COUNT(*)::int FROM lesson_progress lp
       WHERE lp.enrolment_id = e.id AND lp.completed_at IS NOT NULL
         AND lp.lesson_id::text IN (SELECT l->>'id' FROM jsonb_array_elements(v.snapshot->'modules') m,
           jsonb_array_elements(m->'lessons') l)) AS completed_lessons
  FROM course_live_versions lv JOIN course_versions v ON v.id = lv.version_id
  WHERE lv.course_id = e.course_id AND lv.language_code IN (up.language_code, c.fallback_language_code)
  ORDER BY (lv.language_code = up.language_code) DESC
  LIMIT 1
) sv ON TRUE`;

const percent = (done, total) => (total ? Math.round((done / total) * 100) : 0);

const progressSummary = (completed, total) => ({
  completedLessons: completed ?? 0,
  totalLessons: total ?? 0,
  percent: percent(completed ?? 0, total ?? 0),
});

/** Lessons of a snapshot in course order, with their module. */
function flattenLessons(snapshot) {
  return snapshot.modules.flatMap((m) => m.lessons.map((l) => ({ module: m, lesson: l })));
}

/** Video lessons count as complete once 90% has been watched. */
const VIDEO_COMPLETE_RATIO = 0.9;

/**
 * Status of one lesson for a student.
 * @returns {{ status: 'not_started' | 'in_progress' | 'completed', positionSeconds: number, durationSeconds: number | null, completedAt: Date | null, lastViewedAt: Date | null }}
 */
function lessonProgress(row) {
  if (!row) return { status: "not_started", positionSeconds: 0, durationSeconds: null, completedAt: null, lastViewedAt: null };
  return {
    status: row.completed_at ? "completed" : "in_progress",
    positionSeconds: row.position_seconds,
    durationSeconds: row.duration_seconds,
    completedAt: row.completed_at,
    lastViewedAt: row.last_viewed_at,
  };
}

/**
 * Modules and lessons of `snapshot` with the student's progress on each, the overall
 * summary and the lesson to resume from.
 */
function progressTree(snapshot, progressRows, lastLessonId) {
  const byLesson = new Map(progressRows.map((r) => [r.lesson_id, r]));
  const flat = flattenLessons(snapshot);
  let completed = 0;
  const modules = snapshot.modules.map((m) => ({
    id: m.id,
    title: m.title,
    lessons: m.lessons.map((l) => {
      const progress = lessonProgress(byLesson.get(l.id));
      if (progress.status === "completed") completed += 1;
      return { id: l.id, title: l.title, type: l.type, estimatedMinutes: l.estimatedMinutes, progress };
    }),
  }));

  // Resume where the student last was; if that lesson is finished (or gone), the next
  // unfinished lesson after it; failing that the first unfinished lesson.
  const done = (l) => byLesson.get(l.id)?.completed_at;
  const lastIndex = flat.findIndex((x) => x.lesson.id === lastLessonId);
  let resume = null;
  if (lastIndex >= 0 && !done(flat[lastIndex].lesson)) resume = flat[lastIndex];
  else resume = flat.slice(lastIndex + 1).find((x) => !done(x.lesson)) ?? flat.find((x) => !done(x.lesson)) ?? null;

  return {
    modules,
    progress: progressSummary(completed, flat.length),
    resume: resume && {
      lessonId: resume.lesson.id,
      lessonTitle: resume.lesson.title,
      moduleId: resume.module.id,
      positionSeconds: byLesson.get(resume.lesson.id)?.position_seconds ?? 0,
    },
  };
}

/** The published version a student is served for a course, or null if none is live. */
async function servedVersion(db, courseId, preferredLanguage) {
  const { rows } = await db.query(
    `SELECT v.id, v.version_number, v.published_at, v.language_code, v.snapshot, c.status AS course_status
     FROM courses c
     JOIN course_live_versions lv ON lv.course_id = c.id AND lv.language_code IN ($2, c.fallback_language_code)
     JOIN course_versions v ON v.id = lv.version_id
     WHERE c.id = $1
     ORDER BY (lv.language_code = $2) DESC LIMIT 1`,
    [courseId, preferredLanguage]
  );
  return rows[0] ?? null;
}

/** Throws unless the enrolment currently gives access to the course. */
function assertAccess(enrolment) {
  if (!enrolment) throw new AppError(403, "NOT_ENROLLED", "You are not enrolled in this course");
  if (enrolment.revoked_at) throw new AppError(403, "ACCESS_REVOKED", "Your access to this course has been removed");
  if (enrolment.expires_at && enrolment.expires_at <= new Date()) {
    throw new AppError(403, "ACCESS_EXPIRED", "Your access to this course has expired", { expiresAt: enrolment.expires_at });
  }
}

function assertLessonInSnapshot(snapshot, lessonId) {
  const flat = flattenLessons(snapshot);
  const index = flat.findIndex((x) => x.lesson.id === lessonId);
  if (index < 0) throw notFound("Lesson not found");
  return { flat, index, ...flat[index] };
}

module.exports = {
  STATUS_SQL,
  SERVED_PROGRESS_SQL,
  VIDEO_COMPLETE_RATIO,
  progressSummary,
  flattenLessons,
  lessonProgress,
  progressTree,
  servedVersion,
  assertAccess,
  assertLessonInSnapshot,
};
