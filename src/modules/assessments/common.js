// Database helpers shared by the admin and student assessment APIs.
const { signedMediaUrl } = require("../../lib/mediaUrls");
const { AppError } = require("../../lib/errors");
const { servedVersion, flattenLessons } = require("../enrolments/common");
const { buildAttemptQuestions, gradeAnswer, totals, eligibility, isOverdue } = require("./engine");
const { issueAfterPass } = require("../certificates/certificates.service");
const { attemptRoundSince } = require("../certificates/renewal");
const { userLanguage, localise, phrase } = require("../../lib/translations");

/** Course title in the course's fallback language (`c` must be in scope, gives `ct`). */
const COURSE_TITLE_JOIN = `LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code`;

/** ILIKE pattern matching `q` anywhere, with wildcards escaped. */
const likePattern = (q) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

const personName = (first, last) => [first, last].filter(Boolean).join(" ") || null;

/** Unused, unrevoked, unexpired retake grant for a student, if any. */
async function activeGrant(db, assessmentId, userId) {
  const { rows } = await db.query(
    `SELECT * FROM retake_grants WHERE assessment_id = $1 AND user_id = $2
       AND used_at IS NULL AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY created_at DESC LIMIT 1`,
    [assessmentId, userId]
  );
  return rows[0] ?? null;
}

/** The oldest unused, unvoided retake-fee payment (locked when starting an attempt). */
async function activeFeeCredit(db, assessmentId, userId, lock = false) {
  const { rows } = await db.query(
    `SELECT * FROM payments WHERE purpose = 'retake_fee' AND assessment_id = $1 AND user_id = $2
       AND used_attempt_id IS NULL AND voided_at IS NULL
     ORDER BY paid_at, created_at LIMIT 1 ${lock ? "FOR UPDATE" : ""}`,
    [assessmentId, userId]
  );
  return rows[0] ?? null;
}

const hasAccess = (e) => Boolean(e && !e.revoked_at && (!e.expires_at || e.expires_at > new Date()));

/**
 * Whether the unlock rule is met: `after_lessons` needs every lesson of the assessment's
 * module (or of the whole course) in the student's served version to be complete.
 */
async function isUnlocked(db, assessment, enrolment) {
  if (assessment.unlock_rule === "always") return true;
  if (!enrolment) return false;
  const lang = (await db.query("SELECT language_code FROM user_preferences WHERE user_id = $1", [enrolment.user_id])).rows[0]?.language_code;
  const version = await servedVersion(db, assessment.course_id, lang ?? null);
  if (!version) return false;
  let lessons = flattenLessons(version.snapshot);
  if (assessment.module_id && lessons.some((x) => x.module.id === assessment.module_id)) {
    lessons = lessons.filter((x) => x.module.id === assessment.module_id);
  }
  const ids = lessons.map((x) => x.lesson.id);
  if (!ids.length) return true;
  const done = (await db.query(
    "SELECT COUNT(*)::int AS n FROM lesson_progress WHERE enrolment_id = $1 AND completed_at IS NOT NULL AND lesson_id = ANY($2::uuid[])",
    [enrolment.id, ids]
  )).rows[0].n;
  return done === ids.length;
}

async function findEnrolment(db, userId, courseId, lock = false) {
  const { rows } = await db.query(
    `SELECT * FROM enrolments WHERE user_id = $1 AND course_id = $2 ${lock ? "FOR UPDATE" : ""}`,
    [userId, courseId]
  );
  return rows[0] ?? null;
}

async function studentAttempts(db, assessmentId, userId) {
  const { rows } = await db.query(
    "SELECT * FROM assessment_attempts WHERE assessment_id = $1 AND user_id = $2 ORDER BY attempt_number",
    [assessmentId, userId]
  );
  return rows;
}

/**
 * Everything `eligibility` needs, loaded from the database. Close overdue attempts first.
 * While the student renews a certificate with this course, only attempts from the renewal
 * round count (`attempts`): an assessment passed before can be taken again, with fresh
 * attempts. `allAttempts` is the whole history.
 */
async function loadEligibility(db, assessment, userId, enrolment, { lock = false } = {}) {
  const e = enrolment === undefined ? await findEnrolment(db, userId, assessment.course_id) : enrolment;
  const allAttempts = await studentAttempts(db, assessment.id, userId);
  const since = await attemptRoundSince(db, userId, assessment.course_id);
  const attempts = since
    ? allAttempts.filter((t) => t.status === "in_progress" || new Date(t.started_at) >= new Date(since))
    : allAttempts;
  const grant = await activeGrant(db, assessment.id, userId);
  const feeCredit = await activeFeeCredit(db, assessment.id, userId, lock);
  const unlocked = await isUnlocked(db, assessment, e);
  return {
    attempts,
    allAttempts,
    grant,
    feeCredit,
    enrolment: e,
    result: eligibility({ assessment, attempts, grant, feeCredit, hasAccess: hasAccess(e), unlocked }),
  };
}

/**
 * A question in `lang`: translated prompt and explanation, and option labels by position.
 * True/false options use the language's words for True and False.
 */
function localiseQuestion(q, lang) {
  const out = localise(q, q.translations, lang, ["prompt", "explanation"]);
  const labels = lang ? q.translations?.[lang]?.options : null;
  out.options = (q.options ?? []).map((o, i) => {
    if (q.type === "true_false" && lang) return { ...o, label: phrase(lang, i === 0 ? "true" : "false") };
    const l = Array.isArray(labels) ? labels[i] : null;
    return typeof l === "string" && l.trim() ? { ...o, label: l } : o;
  });
  delete out.translations;
  return out;
}

/** The assessment's questions with options and correct answers, in assessment order, in `lang`. */
async function assessmentQuestions(db, assessmentId, lang = null) {
  const { rows } = await db.query(
    `SELECT q.id, q.type, q.prompt, q.explanation, q.points, q.translations,
       COALESCE((SELECT json_agg(json_build_object('id', o.id, 'label', o.label, 'isCorrect', o.is_correct) ORDER BY o.position)
                 FROM question_options o WHERE o.question_id = q.id), '[]') AS options
     FROM assessment_questions aq JOIN questions q ON q.id = aq.question_id
     WHERE aq.assessment_id = $1 ORDER BY aq.position`,
    [assessmentId]
  );
  return rows.map((q) => localiseQuestion(q, lang));
}

/** An assessment's student-facing title and instructions in `lang`. */
const localiseAssessment = (a, lang) => localise(a, a.translations, lang, ["title", "instructions"]);

/** Codes returned when a student cannot start an attempt (409, details.eligibility). */
const BLOCKED = {
  unavailable: ["ASSESSMENT_UNAVAILABLE", "This assessment is not open"],
  no_access: ["NO_ACCESS", "You no longer have access to this course"],
  awaiting_grading: ["AWAITING_GRADING", "Your last attempt is still being marked"],
  passed: ["ALREADY_PASSED", "You have already passed this assessment"],
  locked: ["ASSESSMENT_LOCKED", "Finish the lessons first to unlock this assessment"],
  no_attempts_left: ["NO_ATTEMPTS_LEFT", "You have used all your attempts"],
  deadline_passed: ["RETAKE_DEADLINE_PASSED", "The deadline for retakes has passed"],
  waiting: ["RETAKE_WAITING", "You can retake this assessment later"],
  fee_required: ["RETAKE_FEE_REQUIRED", "A fee is needed to retake this assessment"],
};

function blockedError(result) {
  const [code, message] = BLOCKED[result.status] ?? ["ATTEMPT_NOT_ALLOWED", "You cannot start this assessment now"];
  return new AppError(409, code, message, { eligibility: result });
}

/**
 * Starts a new attempt (inside a transaction, with the enrolment locked). The questions
 * are frozen into the attempt; a retake grant, if used, is spent.
 */
async function createAttempt(db, { assessment, enrolment, attempts, grant, feeCredit, result }) {
  // Questions are frozen in the student's language (default text where there is no translation).
  const lang = await userLanguage(db, enrolment.user_id);
  const questions = buildAttemptQuestions(assessment, await assessmentQuestions(db, assessment.id, lang));
  const isRetake = attempts.length > 0;
  // Numbers run on over the whole history (a renewal round starts its own count of attempts).
  const number = (await db.query(
    "SELECT COALESCE(MAX(attempt_number), 0) + 1 AS n FROM assessment_attempts WHERE assessment_id = $1 AND user_id = $2",
    [assessment.id, enrolment.user_id]
  )).rows[0].n;
  const usedGrant = isRetake && grant ? grant : null;
  const paidBy = isRetake && result.feePaid ? feeCredit : null;
  const fee =
    isRetake && assessment.retake_fee_minor ? (result.feeWaived ? "waived" : paidBy ? "paid" : "unpaid") : "not_required";
  const deadline = assessment.time_limit_minutes ? new Date(Date.now() + assessment.time_limit_minutes * 60_000) : null;
  const { rows } = await db.query(
    `INSERT INTO assessment_attempts (assessment_id, enrolment_id, user_id, attempt_number, questions, passing_score,
       result_visibility, deadline_at, max_points, is_retake, retake_fee_status, retake_grant_id, retake_payment_id, language_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
    [
      assessment.id, enrolment.id, enrolment.user_id, number, JSON.stringify(questions), assessment.passing_score,
      assessment.result_visibility, deadline, questions.reduce((s, q) => s + q.points, 0), isRetake, fee, usedGrant?.id ?? null,
      paidBy?.id ?? null, lang,
    ]
  );
  if (usedGrant) await db.query("UPDATE retake_grants SET used_at = NOW() WHERE id = $1", [usedGrant.id]);
  if (paidBy) await db.query("UPDATE payments SET used_attempt_id = $2, used_at = NOW() WHERE id = $1", [paidBy.id, rows[0].id]);
  return rows[0];
}

/** API shape of an uploaded evidence file, with a short-lived link to view it. */
function toEvidenceFile(r) {
  const link = signedMediaUrl(r.id);
  return {
    id: r.id, kind: r.kind, mimeType: r.mime_type, originalName: r.original_name, sizeBytes: Number(r.size_bytes),
    url: link.url, urlExpiresAt: link.expiresAt,
  };
}

/** The evidence files uploaded with these answers, by asset id. */
async function answerFiles(db, answers) {
  const ids = [...new Set(answers.flatMap((a) => a.upload_asset_ids ?? []))];
  if (!ids.length) return new Map();
  const { rows } = await db.query(
    "SELECT id, kind, mime_type, original_name, size_bytes FROM media_assets WHERE id = ANY($1::uuid[])",
    [ids]
  );
  return new Map(rows.map((r) => [r.id, toEvidenceFile(r)]));
}

async function attemptAnswers(db, attemptId) {
  return (await db.query("SELECT * FROM attempt_answers WHERE attempt_id = $1", [attemptId])).rows;
}

/**
 * Submits an attempt: unanswered questions get an empty answer, choice questions are
 * graded automatically, and the attempt becomes `graded`, or `pending_review` when a
 * written answer needs a person. Returns the updated row.
 */
async function finaliseAttempt(db, attempt, { timedOut = false } = {}) {
  for (const q of attempt.questions) {
    await db.query("INSERT INTO attempt_answers (attempt_id, question_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [attempt.id, q.id]);
  }
  const answers = new Map((await attemptAnswers(db, attempt.id)).map((a) => [a.question_id, a]));
  let needsReview = false;
  for (const q of attempt.questions) {
    const g = gradeAnswer(q, answers.get(q.id));
    if (g.points === null) {
      needsReview = true;
      continue;
    }
    await db.query(
      "UPDATE attempt_answers SET is_correct = $3, points_awarded = $4, graded_at = NOW() WHERE attempt_id = $1 AND question_id = $2",
      [attempt.id, q.id, g.isCorrect, g.points]
    );
    answers.get(q.id).points_awarded = g.points;
  }
  const submittedAt = timedOut ? attempt.deadline_at : new Date();
  if (needsReview) {
    const { rows } = await db.query(
      "UPDATE assessment_attempts SET status = 'pending_review', submitted_at = $2, timed_out = $3 WHERE id = $1 RETURNING *",
      [attempt.id, submittedAt, timedOut]
    );
    return rows[0];
  }
  const t = totals(attempt.questions, answers, attempt.passing_score);
  const { rows } = await db.query(
    `UPDATE assessment_attempts SET status = 'graded', submitted_at = $2, timed_out = $3, score_points = $4,
       score_percent = $5, passed = $6, graded_at = NOW() WHERE id = $1 RETURNING *`,
    [attempt.id, submittedAt, timedOut, t.scorePoints, t.scorePercent, t.passed]
  );
  // Passing the last required assessment can complete the certificate requirements.
  await issueAfterPass(db, rows[0]);
  return rows[0];
}

/** Closes the attempt if its time ran out (the server is the clock). Returns the current row. */
async function closeIfOverdue(db, attempt) {
  if (!isOverdue(attempt)) return attempt;
  return finaliseAttempt(db, attempt, { timedOut: true });
}

/** Closes every overdue attempt of a student on one assessment. */
async function closeOverdueFor(db, assessmentId, userId) {
  const { rows } = await db.query(
    "SELECT * FROM assessment_attempts WHERE assessment_id = $1 AND user_id = $2 AND status = 'in_progress' FOR UPDATE",
    [assessmentId, userId]
  );
  for (const a of rows) await closeIfOverdue(db, a);
}

/** Admin-facing summary of an attempt row joined with student and assessment fields. */
const toAttemptSummary = (r) => ({
  id: r.id,
  assessment: { id: r.assessment_id, title: r.assessment_title, resultVisibility: r.assessment_result_visibility },
  course: { id: r.course_id, slug: r.course_slug, title: r.course_title },
  student: { id: r.user_id, email: r.email, firstName: r.first_name, lastName: r.last_name },
  enrolmentId: r.enrolment_id,
  attemptNumber: r.attempt_number,
  isRetake: r.is_retake,
  status: r.status,
  startedAt: r.started_at,
  deadlineAt: r.deadline_at,
  submittedAt: r.submitted_at,
  timedOut: r.timed_out,
  scorePoints: r.score_points,
  maxPoints: r.max_points,
  scorePercent: r.score_percent === null ? null : Number(r.score_percent),
  passingScore: r.passing_score,
  passed: r.passed,
  gradedAt: r.graded_at,
  gradedBy: r.graded_by ? { id: r.graded_by, name: personName(r.graded_by_first, r.graded_by_last) } : null,
  resultVisibility: r.result_visibility,
  resultsReleasedAt: r.results_released_at,
  retakeFeeStatus: r.retake_fee_status,
  retakeGrantId: r.retake_grant_id,
  retakePaymentId: r.retake_payment_id,
});

const ATTEMPT_SELECT = `SELECT t.*, a.title AS assessment_title, a.result_visibility AS assessment_result_visibility, a.course_id,
    c.slug AS course_slug, ct.title AS course_title, u.email, u.first_name, u.last_name,
    gb.first_name AS graded_by_first, gb.last_name AS graded_by_last
  FROM assessment_attempts t
  JOIN assessments a ON a.id = t.assessment_id
  JOIN courses c ON c.id = a.course_id
  ${COURSE_TITLE_JOIN}
  JOIN users u ON u.id = t.user_id
  LEFT JOIN users gb ON gb.id = t.graded_by`;

module.exports = {
  COURSE_TITLE_JOIN,
  ATTEMPT_SELECT,
  likePattern,
  personName,
  hasAccess,
  activeGrant,
  activeFeeCredit,
  findEnrolment,
  loadEligibility,
  assessmentQuestions,
  localiseQuestion,
  localiseAssessment,
  blockedError,
  createAttempt,
  attemptAnswers,
  answerFiles,
  toEvidenceFile,
  finaliseAttempt,
  closeIfOverdue,
  closeOverdueFor,
  toAttemptSummary,
};
