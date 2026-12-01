// Marks enrolments as completed when every lesson of the version the student is served is
// done, but nothing set `completed_at` yet. That happens when a course is republished
// without the lessons the student hadn't finished: no lesson save follows, so the normal
// check in saveProgress never runs. Completing can earn the course certificate.
const { SERVED_PROGRESS_SQL } = require("./common");

const PENDING_SQL = `SELECT e.id FROM enrolments e
  JOIN courses c ON c.id = e.course_id
  LEFT JOIN user_preferences up ON up.user_id = e.user_id
  ${SERVED_PROGRESS_SQL}
  WHERE e.completed_at IS NULL AND e.revoked_at IS NULL
    AND sv.total_lessons > 0 AND sv.completed_lessons >= sv.total_lessons`;

/**
 * Completes the enrolments of a course (`courseId`) or one enrolment (`enrolmentId`)
 * whose lessons are all done, and issues certificates they now qualify for.
 * Run inside a transaction.
 * @returns {Promise<{ enrolmentId: string, completedAt: Date, certificate: object | null }[]>}
 */
async function catchUpCompletion(db, { courseId, enrolmentId }) {
  const { rows } = await db.query(`${PENDING_SQL} AND ${enrolmentId ? "e.id" : "e.course_id"} = $1`, [
    enrolmentId ?? courseId,
  ]);
  if (!rows.length) return [];
  // Loaded here: the certificates service uses this module too.
  const { issueIfEligible } = require("../certificates/certificates.service");
  const done = [];
  for (const { id } of rows) {
    const updated = await db.query(
      "UPDATE enrolments SET completed_at = NOW() WHERE id = $1 AND completed_at IS NULL RETURNING completed_at",
      [id]
    );
    if (!updated.rows[0]) continue;
    const certificate = await issueIfEligible(db, id);
    done.push({ enrolmentId: id, completedAt: updated.rows[0].completed_at, certificate });
  }
  return done;
}

module.exports = { catchUpCompletion };
