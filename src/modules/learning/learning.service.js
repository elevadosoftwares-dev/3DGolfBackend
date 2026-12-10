// Student portal: my courses, course content and progress.
const { query, withTransaction } = require("../../config/db");
const { hydrateSnapshot } = require("../courses/snapshot");
const { notFound } = require("../../lib/errors");
const { issueIfEligible } = require("../certificates/certificates.service");
const { catchUpCompletion } = require("../enrolments/completion");
const {
  STATUS_SQL,
  SERVED_PROGRESS_SQL,
  VIDEO_COMPLETE_RATIO,
  progressSummary,
  lessonProgress,
  progressTree,
  servedVersion,
  assertAccess,
  assertLessonInSnapshot,
} = require("../enrolments/common");
const { withUrl } = require("../courses/draft");

async function preferredLanguage(userId, override) {
  if (override) return override;
  const { rows } = await query("SELECT language_code FROM user_preferences WHERE user_id = $1", [userId]);
  return rows[0]?.language_code ?? null;
}

/** Courses the student can see (revoked ones are hidden; expired ones are shown as expired). */
async function myCourses(userId, { status }) {
  const values = [userId];
  let statusSql = "";
  if (status) {
    values.push(status);
    statusSql = `AND ${STATUS_SQL} = $2`;
  }
  const { rows } = await query(
    `SELECT e.*, ${STATUS_SQL} AS status, c.slug, c.status AS course_status,
       sv.version_id, sv.language_code AS served_language, sv.title, sv.total_lessons, sv.completed_lessons,
       v.snapshot->'coverImage' AS cover_image, v.snapshot->>'summary' AS summary
     FROM enrolments e
     JOIN courses c ON c.id = e.course_id
     LEFT JOIN user_preferences up ON up.user_id = e.user_id
     ${SERVED_PROGRESS_SQL}
     LEFT JOIN course_versions v ON v.id = sv.version_id
     WHERE e.user_id = $1 AND e.revoked_at IS NULL ${statusSql}
       AND sv.version_id IS NOT NULL
     ORDER BY e.last_accessed_at DESC NULLS LAST, e.granted_at DESC`,
    values
  );
  return {
    data: rows.map((r) => ({
      enrolmentId: r.id,
      courseId: r.course_id,
      slug: r.slug,
      title: r.title,
      summary: r.summary,
      coverImage: withUrl(r.cover_image),
      languageCode: r.served_language,
      status: r.status,
      expiresAt: r.expires_at,
      completedAt: r.completed_at,
      lastAccessedAt: r.last_accessed_at,
      lastLessonId: r.last_lesson_id,
      progress: progressSummary(r.completed_lessons, r.total_lessons),
    })),
  };
}

async function findEnrolment(db, userId, courseId, lock = false) {
  const { rows } = await db.query(
    `SELECT * FROM enrolments WHERE user_id = $1 AND course_id = $2 ${lock ? "FOR UPDATE" : ""}`,
    [userId, courseId]
  );
  return rows[0] ?? null;
}

/** Access check plus the version the student is served. */
async function openCourse(db, userId, courseId, lang, lock = false) {
  const enrolment = await findEnrolment(db, userId, courseId, lock);
  assertAccess(enrolment);
  const version = await servedVersion(db, courseId, lang);
  if (!version) throw notFound("This course is not available at the moment");
  return { enrolment, version };
}

const versionInfo = (v) => ({
  id: v.id,
  versionNumber: v.version_number,
  languageCode: v.language_code,
  publishedAt: v.published_at,
});

/** The published course in the student's language with their progress on every lesson. */
async function getCourse(userId, courseId, { lang }) {
  const db = { query };
  const { enrolment, version } = await openCourse(db, userId, courseId, await preferredLanguage(userId, lang));
  await query("UPDATE enrolments SET last_accessed_at = NOW() WHERE id = $1", [enrolment.id]);
  const progressRows = (await query("SELECT * FROM lesson_progress WHERE enrolment_id = $1", [enrolment.id])).rows;
  const tree = progressTree(version.snapshot, progressRows, enrolment.last_lesson_id);
  // Everything done but not marked complete (lessons removed in a newer version).
  if (!enrolment.completed_at && tree.progress.totalLessons > 0 && tree.progress.percent === 100) {
    const [done] = await withTransaction((tx) => catchUpCompletion(tx, { enrolmentId: enrolment.id }));
    if (done) enrolment.completed_at = done.completedAt;
  }
  const byLesson = new Map(tree.modules.flatMap((m) => m.lessons.map((l) => [l.id, l.progress])));
  // The outline needs no lesson video/document links: the lesson page fetches its own.
  const snapshot = hydrateSnapshot(version.snapshot, { lessonMedia: false });
  return {
    enrolment: { id: enrolment.id, expiresAt: enrolment.expires_at, completedAt: enrolment.completed_at, grantedAt: enrolment.granted_at },
    version: versionInfo(version),
    course: {
      ...snapshot,
      modules: snapshot.modules.map((m) => ({
        ...m,
        lessons: m.lessons.map((l) => ({ ...l, progress: byLesson.get(l.id) })),
      })),
    },
    progress: tree.progress,
    resume: tree.resume,
  };
}

const neighbour = (x) => x ? { id: x.lesson.id, title: x.lesson.title, moduleId: x.module.id } : null;

/** One lesson with signed media links. Opening it makes it the resume point. */
async function getLesson(userId, courseId, lessonId, { lang }, { sessionId } = {}) {
  return withTransaction(async (db) => {
    const { enrolment, version } = await openCourse(db, userId, courseId, await preferredLanguage(userId, lang), true);
    const { flat, index, module, lesson } = assertLessonInSnapshot(version.snapshot, lessonId);
    await db.query("UPDATE enrolments SET last_lesson_id = $2, last_accessed_at = NOW() WHERE id = $1", [enrolment.id, lessonId]);
    const { rows } = await db.query(
      `INSERT INTO lesson_progress (enrolment_id, lesson_id, version_id) VALUES ($1, $2, $3)
       ON CONFLICT (enrolment_id, lesson_id) DO UPDATE SET last_viewed_at = NOW(), version_id = EXCLUDED.version_id
       RETURNING *`,
      [enrolment.id, lessonId, version.id]
    );
    const hydrated = hydrateSnapshot(
      { ...version.snapshot, coverImage: null, modules: [{ ...module, lessons: [lesson] }] },
      { sessionId }
    );
    return {
      version: versionInfo(version),
      module: { id: module.id, title: module.title },
      lesson: { ...hydrated.modules[0].lessons[0], progress: lessonProgress(rows[0]) },
      previous: neighbour(flat[index - 1]),
      next: neighbour(flat[index + 1]),
    };
  });
}

/**
 * Fresh links for a lesson's video and document, for when the open ones are about to
 * expire. Same access checks as opening the lesson, without moving the resume point.
 */
async function getLessonMedia(userId, courseId, lessonId, { lang }, { sessionId } = {}) {
  const db = { query };
  const { version } = await openCourse(db, userId, courseId, await preferredLanguage(userId, lang));
  const { module, lesson } = assertLessonInSnapshot(version.snapshot, lessonId);
  const hydrated = hydrateSnapshot(
    { ...version.snapshot, coverImage: null, modules: [{ ...module, lessons: [lesson] }] },
    { sessionId }
  ).modules[0].lessons[0];
  return { lessonId, video: hydrated.video, document: hydrated.document };
}

/**
 * Saves the video position and/or marks a lesson complete. Video lessons complete
 * automatically at 90% watched. Completion is never undone. When every lesson of the
 * served version is complete, the enrolment is marked completed.
 */
async function saveProgress(userId, courseId, lessonId, input, { lang }) {
  return withTransaction(async (db) => {
    const { enrolment, version } = await openCourse(db, userId, courseId, await preferredLanguage(userId, lang), true);
    const { flat, lesson } = assertLessonInSnapshot(version.snapshot, lessonId);
    const current = (await db.query(
      "SELECT * FROM lesson_progress WHERE enrolment_id = $1 AND lesson_id = $2",
      [enrolment.id, lessonId]
    )).rows[0];

    const position = input.positionSeconds ?? current?.position_seconds ?? 0;
    const duration = input.durationSeconds ?? current?.duration_seconds ?? null;
    const watched = lesson.type === "video" && duration > 0 && position >= duration * VIDEO_COMPLETE_RATIO;
    const complete = Boolean(current?.completed_at) || input.completed === true || watched;

    const { rows } = await db.query(
      `INSERT INTO lesson_progress (enrolment_id, lesson_id, version_id, position_seconds, duration_seconds, completed_at)
       VALUES ($1, $2, $3, $4, $5, CASE WHEN $6 THEN NOW() END)
       ON CONFLICT (enrolment_id, lesson_id) DO UPDATE SET
         version_id = EXCLUDED.version_id,
         position_seconds = EXCLUDED.position_seconds,
         duration_seconds = EXCLUDED.duration_seconds,
         completed_at = COALESCE(lesson_progress.completed_at, EXCLUDED.completed_at),
         last_viewed_at = NOW()
       RETURNING *`,
      [enrolment.id, lessonId, version.id, position, duration, complete]
    );
    await db.query("UPDATE enrolments SET last_lesson_id = $2, last_accessed_at = NOW() WHERE id = $1", [enrolment.id, lessonId]);

    const ids = flat.map((x) => x.lesson.id);
    const done = (await db.query(
      "SELECT COUNT(*)::int AS n FROM lesson_progress WHERE enrolment_id = $1 AND completed_at IS NOT NULL AND lesson_id = ANY($2::uuid[])",
      [enrolment.id, ids]
    )).rows[0].n;
    let completedAt = enrolment.completed_at;
    let certificate = null;
    if (!completedAt && done === ids.length) {
      completedAt = (await db.query(
        "UPDATE enrolments SET completed_at = NOW() WHERE id = $1 RETURNING completed_at",
        [enrolment.id]
      )).rows[0].completed_at;
      // Finishing the lessons can complete the certificate requirements.
      certificate = await issueIfEligible(db, enrolment.id);
    }
    return {
      lesson: { id: lessonId, progress: lessonProgress(rows[0]) },
      progress: progressSummary(done, ids.length),
      courseCompletedAt: completedAt,
      // Set when this save earned the course certificate.
      certificateIssued: certificate ? { id: certificate.id, number: certificate.number } : null,
    };
  });
}

module.exports = { myCourses, getCourse, getLesson, getLessonMedia, saveProgress };
