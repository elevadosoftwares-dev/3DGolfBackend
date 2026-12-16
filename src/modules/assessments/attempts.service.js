// Admin: attempt history, manual grading and releasing hidden results.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { AppError, badRequest, conflict, notFound } = require("../../lib/errors");
const { totals, answerOut, MANUAL_TYPES } = require("./engine");
const { issueAfterPass } = require("../certificates/certificates.service");
const notify = require("../notifications/notify");
const { ATTEMPT_SELECT, likePattern, personName, attemptAnswers, answerFiles, closeIfOverdue, toAttemptSummary } = require("./common");
const { scopeWhere } = require("../../lib/scope");

function buildFilters({ q, assessmentId, userId, courseId, status, courseIds }) {
  const where = [];
  const values = [];
  scopeWhere(courseIds, "a.course_id", where, values);
  const add = (sql, value) => {
    values.push(value);
    where.push(sql.replace("?", `$${values.length}`));
  };
  if (q) {
    values.push(likePattern(q));
    const p = `$${values.length}`;
    where.push(`(u.email ILIKE ${p} OR (u.first_name || ' ' || u.last_name) ILIKE ${p} OR a.title ILIKE ${p})`);
  }
  if (assessmentId) add("t.assessment_id = ?", assessmentId);
  if (userId) add("t.user_id = ?", userId);
  if (courseId) add("a.course_id = ?", courseId);
  if (status === "passed") where.push("t.status = 'graded' AND t.passed");
  else if (status === "failed") where.push("t.status = 'graded' AND NOT t.passed");
  else if (status) add("t.status = ?", status);
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

// Waiting longest first when marking; otherwise newest first.
const ORDER_SQL = {
  newest: "COALESCE(t.submitted_at, t.started_at) DESC",
  oldest: "COALESCE(t.submitted_at, t.started_at) ASC",
};

async function listAttempts({ page, pageSize, sort, ...filters }) {
  const { whereSql, values } = buildFilters(filters);
  const total = (await query(
    `SELECT COUNT(*)::int AS n FROM assessment_attempts t JOIN assessments a ON a.id = t.assessment_id
     JOIN users u ON u.id = t.user_id ${whereSql}`,
    values
  )).rows[0].n;
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `${ATTEMPT_SELECT} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, t.id LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(rows.map(toAttemptSummary), total, { page, pageSize });
}

async function findAttempt(db, id, lock = false) {
  if (lock) {
    const locked = await db.query("SELECT * FROM assessment_attempts WHERE id = $1 FOR UPDATE", [id]);
    if (!locked.rows[0]) throw notFound("Attempt not found");
    await closeIfOverdue(db, locked.rows[0]);
  }
  const { rows } = await db.query(`${ATTEMPT_SELECT} WHERE t.id = $1`, [id]);
  if (!rows[0]) throw notFound("Attempt not found");
  return rows[0];
}

/** One attempt with every question, the correct answers, the student's answers and marks. */
async function attemptDetail(db, row) {
  const rows = await attemptAnswers(db, row.id);
  const answers = new Map(rows.map((a) => [a.question_id, a]));
  const files = await answerFiles(db, rows);
  const graders = new Map(
    (await db.query(
      "SELECT id, first_name, last_name FROM users WHERE id = ANY($1::uuid[])",
      [[...new Set([...answers.values()].map((a) => a.graded_by).filter(Boolean))]]
    )).rows.map((u) => [u.id, personName(u.first_name, u.last_name)])
  );
  return {
    ...toAttemptSummary(row),
    questions: row.questions.map((q) => {
      const a = answers.get(q.id);
      return {
        id: q.id,
        type: q.type,
        prompt: q.prompt,
        explanation: q.explanation,
        points: q.points,
        options: q.options,
        answer: a ? { ...answerOut(a, files), answeredAt: a.answered_at } : null,
        isCorrect: a?.is_correct ?? null,
        pointsAwarded: a?.points_awarded ?? null,
        needsGrading: MANUAL_TYPES.has(q.type) && row.status === "pending_review" && a?.points_awarded == null,
        graderComment: a?.grader_comment ?? null,
        gradedBy: a?.graded_by ? { id: a.graded_by, name: graders.get(a.graded_by) ?? null } : null,
        gradedAt: a?.graded_at ?? null,
      };
    }),
  };
}

async function getAttempt(id) {
  return withTransaction(async (db) => attemptDetail(db, await findAttempt(db, id, true)));
}

/**
 * Marks answers by hand and finalises the attempt. Written answers of a pending attempt
 * must all receive points. Graded attempts may be re-marked (any question); the change is
 * audited and the score recalculated.
 * @param {{ questionId: string, points: number, comment?: string | null }[]} marks
 */
async function grade(actor, id, marks, ctx) {
  return withTransaction(async (db) => {
    const row = await findAttempt(db, id, true);
    if (row.status === "in_progress") throw conflict("ATTEMPT_IN_PROGRESS", "The student has not submitted this attempt yet");
    const questions = new Map(row.questions.map((q) => [q.id, q]));
    const issues = [];
    marks.forEach((m, i) => {
      const q = questions.get(m.questionId);
      if (!q) issues.push({ location: "body", field: `answers.${i}.questionId`, message: "Question is not part of this attempt" });
      else if (m.points > q.points) issues.push({ location: "body", field: `answers.${i}.points`, message: `At most ${q.points} points` });
    });
    if (new Set(marks.map((m) => m.questionId)).size !== marks.length) {
      issues.push({ location: "body", field: "answers", message: "Each question can be marked only once" });
    }
    if (issues.length) throw badRequest("VALIDATION_ERROR", "Invalid marks", issues);

    const before = await attemptAnswers(db, id);
    for (const m of marks) {
      const q = questions.get(m.questionId);
      await db.query(
        `INSERT INTO attempt_answers (attempt_id, question_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, m.questionId]
      );
      await db.query(
        `UPDATE attempt_answers SET points_awarded = $3, is_correct = $4, grader_comment = $5, graded_by = $6, graded_at = NOW()
         WHERE attempt_id = $1 AND question_id = $2`,
        [id, m.questionId, m.points, m.points === q.points, m.comment ?? null, actor.id]
      );
    }
    const answers = new Map((await attemptAnswers(db, id)).map((a) => [a.question_id, a]));
    const ungraded = row.questions.filter((q) => answers.get(q.id)?.points_awarded == null).map((q) => q.id);
    if (ungraded.length) {
      throw new AppError(400, "GRADING_INCOMPLETE", "Give points for every answer that needs marking", {
        questionIds: ungraded,
      });
    }
    const t = totals(row.questions, answers, row.passing_score);
    const graded = await db.query(
      `UPDATE assessment_attempts SET status = 'graded', score_points = $2, score_percent = $3, passed = $4,
         graded_at = NOW(), graded_by = $5 WHERE id = $1 RETURNING *`,
      [id, t.scorePoints, t.scorePercent, t.passed, actor.id]
    );
    await issueAfterPass(db, graded.rows[0]);
    // The student couldn't see a result while it waited for marking; tell them it is ready.
    if (row.status === "pending_review") await notify.assessmentResult(db, graded.rows[0]);
    await audit(db, {
      actor, action: row.status === "graded" ? "attempt.regraded" : "attempt.graded", entityType: "attempt", entityId: id,
      before: {
        status: row.status, scorePercent: row.score_percent === null ? null : Number(row.score_percent), passed: row.passed,
        marks: before.filter((a) => marks.some((m) => m.questionId === a.question_id)).map((a) => ({ questionId: a.question_id, points: a.points_awarded })),
      },
      after: { status: "graded", scorePercent: t.scorePercent, passed: t.passed, marks },
      ctx,
    });
    return attemptDetail(db, await findAttempt(db, id));
  });
}

/** Shows one attempt's hidden result (visibility `none`) to the student. */
async function release(actor, id, ctx) {
  return withTransaction(async (db) => {
    const row = await findAttempt(db, id, true);
    if (row.status !== "graded") throw conflict("NOT_GRADED", "Grade the attempt before releasing the result");
    if (row.result_visibility !== "none") throw conflict("ALREADY_VISIBLE", "Students already see this result");
    if (row.results_released_at) throw conflict("ALREADY_RELEASED", "The result was already released");
    const released = await db.query("UPDATE assessment_attempts SET results_released_at = NOW() WHERE id = $1 RETURNING *", [id]);
    await issueAfterPass(db, released.rows[0]);
    await notify.assessmentResult(db, released.rows[0]);
    await audit(db, { actor, action: "attempt.result_released", entityType: "attempt", entityId: id, ctx });
    return attemptDetail(db, await findAttempt(db, id));
  });
}

module.exports = { listAttempts, getAttempt, grade, release };
