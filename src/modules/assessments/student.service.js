// Student portal: taking assessments. The server keeps time and grades; correct answers
// never leave the server unless the assessment's result visibility allows it.
const crypto = require("crypto");
const fs = require("fs/promises");
const { withTransaction } = require("../../config/db");
const { storage } = require("../../lib/storage");
const { detectFileType, EVIDENCE_LIMITS, MAX_EVIDENCE_FILES } = require("../../lib/fileTypes");
const { cleanFileName } = require("../media/media.service");
const { AppError, badRequest, conflict, notFound } = require("../../lib/errors");
const { attemptForStudent, resultVisible, answerOut } = require("./engine");
const {
  findEnrolment,
  loadEligibility,
  blockedError,
  createAttempt,
  attemptAnswers,
  answerFiles,
  toEvidenceFile,
  finaliseAttempt,
  closeIfOverdue,
  closeOverdueFor,
  localiseAssessment,
} = require("./common");
const { userLanguage } = require("../../lib/translations");

const toSummary = (a, lang) => toSummaryRow(localiseAssessment(a, lang));
const toSummaryRow = (a) => ({
  id: a.id,
  moduleId: a.module_id,
  title: a.title,
  instructions: a.instructions,
  isRequired: a.is_required,
  unlockRule: a.unlock_rule,
  passingScore: a.passing_score,
  timeLimitMinutes: a.time_limit_minutes,
  maxAttempts: a.max_attempts,
  questionCount: a.questions_per_attempt ? Math.min(a.questions_per_attempt, a.question_count) : a.question_count,
  resultVisibility: a.result_visibility,
});

/** Short form of an attempt for history lists; the result only if the student may see it. */
const attemptListItem = (t) => ({
  id: t.id,
  attemptNumber: t.attempt_number,
  status: t.status,
  isRetake: t.is_retake,
  startedAt: t.started_at,
  deadlineAt: t.deadline_at,
  submittedAt: t.submitted_at,
  timedOut: t.timed_out,
  result: resultVisible(t)
    ? { scorePoints: t.score_points, maxPoints: t.max_points, scorePercent: Number(t.score_percent), passed: t.passed, gradedAt: t.graded_at }
    : null,
});

function bestResult(attempts) {
  const visible = attempts.filter(resultVisible);
  if (!visible.length) return null;
  const best = visible.reduce((b, t) => (Number(t.score_percent) > Number(b.score_percent) ? t : b));
  return { attemptId: best.id, scorePercent: Number(best.score_percent), passed: best.passed };
}

/** Enrolment needed to see a course's assessments; past results stay visible after access ends. */
async function requireEnrolment(db, userId, courseId, lock = false) {
  const enrolment = await findEnrolment(db, userId, courseId, lock);
  if (!enrolment) throw new AppError(403, "NOT_ENROLLED", "You are not enrolled in this course");
  return enrolment;
}

const ASSESSMENT_SQL = `SELECT a.*, (SELECT COUNT(*)::int FROM assessment_questions aq WHERE aq.assessment_id = a.id) AS question_count
  FROM assessments a`;

async function listForCourse(userId, courseId) {
  return withTransaction(async (db) => {
    const enrolment = await requireEnrolment(db, userId, courseId);
    const lang = await userLanguage(db, userId);
    // Published ones, plus any no longer open that the student has attempted (their history).
    const { rows } = await db.query(
      `${ASSESSMENT_SQL} WHERE a.course_id = $1 AND (a.status = 'published'
         OR EXISTS (SELECT 1 FROM assessment_attempts t WHERE t.assessment_id = a.id AND t.user_id = $2))
       ORDER BY a.published_at NULLS LAST, a.created_at`,
      [courseId, userId]
    );
    const data = [];
    for (const a of rows) {
      await closeOverdueFor(db, a.id, userId);
      const { result, attempts } = await loadEligibility(db, a, userId, enrolment);
      data.push({ ...toSummary(a, lang), eligibility: result, attemptsCount: attempts.length, bestResult: bestResult(attempts) });
    }
    return { data };
  });
}

async function findForStudent(db, courseId, assessmentId) {
  const { rows } = await db.query(`${ASSESSMENT_SQL} WHERE a.id = $1 AND a.course_id = $2`, [assessmentId, courseId]);
  if (!rows[0]) throw notFound("Assessment not found");
  return rows[0];
}

async function getForStudent(userId, courseId, assessmentId) {
  return withTransaction(async (db) => {
    const enrolment = await requireEnrolment(db, userId, courseId);
    const a = await findForStudent(db, courseId, assessmentId);
    await closeOverdueFor(db, a.id, userId);
    const { result, attempts, allAttempts } = await loadEligibility(db, a, userId, enrolment);
    if (a.status !== "published" && !allAttempts.length) throw notFound("Assessment not found");
    return {
      ...toSummary(a, await userLanguage(db, userId)),
      retake: {
        waitHours: a.retake_wait_hours,
        windowDays: a.retake_window_days,
        fee: a.retake_fee_minor ? { amountMinor: a.retake_fee_minor, currency: a.retake_fee_currency } : null,
      },
      eligibility: result,
      bestResult: bestResult(attempts),
      // The whole history (during a renewal, eligibility counts only the renewal round).
      attempts: allAttempts.map(attemptListItem).reverse(),
    };
  });
}

const remainingSeconds = (t) =>
  t.status === "in_progress" && t.deadline_at ? Math.max(0, Math.round((new Date(t.deadline_at).getTime() - Date.now()) / 1000)) : null;

async function studentView(db, attempt) {
  const answers = await attemptAnswers(db, attempt.id);
  return { ...attemptForStudent(attempt, answers, await answerFiles(db, answers)), remainingSeconds: remainingSeconds(attempt) };
}

/**
 * Starts an attempt, or returns the one already open (`resumed: true`). Needs current
 * access to the course and the retake rules to allow it (409 with details.eligibility).
 */
async function startAttempt(userId, courseId, assessmentId) {
  return withTransaction(async (db) => {
    // Locking the enrolment serialises starts by the same student.
    const enrolment = await requireEnrolment(db, userId, courseId, true);
    const assessment = await findForStudent(db, courseId, assessmentId);
    await closeOverdueFor(db, assessment.id, userId);
    const loaded = await loadEligibility(db, assessment, userId, enrolment, { lock: true });
    const open = loaded.attempts.find((t) => t.status === "in_progress");
    if (open) return { resumed: true, attempt: await studentView(db, open) };
    if (loaded.result.status === "no_access") {
      if (enrolment.revoked_at) throw new AppError(403, "ACCESS_REVOKED", "Your access to this course has been removed");
      throw new AppError(403, "ACCESS_EXPIRED", "Your access to this course has expired", { expiresAt: enrolment.expires_at });
    }
    if (!loaded.result.canStart) throw blockedError(loaded.result);
    const attempt = await createAttempt(db, { assessment, enrolment, ...loaded });
    return { resumed: false, attempt: await studentView(db, attempt) };
  });
}

/** The student's own attempt, locked; an attempt whose time ran out is submitted first. */
async function ownAttempt(db, userId, attemptId) {
  const { rows } = await db.query("SELECT * FROM assessment_attempts WHERE id = $1 AND user_id = $2 FOR UPDATE", [attemptId, userId]);
  if (!rows[0]) throw notFound("Attempt not found");
  return closeIfOverdue(db, rows[0]);
}

async function getAttempt(userId, attemptId) {
  return withTransaction(async (db) => studentView(db, await ownAttempt(db, userId, attemptId)));
}

function assertAnswerShape(question, { optionIds, text }) {
  const fail = (field, message) => badRequest("INVALID_ANSWER", message, [{ location: "body", field, message }]);
  if (question.type === "text") {
    if (optionIds !== undefined) throw fail("optionIds", "This question needs a written answer");
    return { optionIds: [], text: text ?? "" };
  }
  if (question.type === "upload") {
    // The photos and videos are uploaded separately; the text is an optional note.
    if (optionIds !== undefined) throw fail("optionIds", "Upload a photo or video for this question");
    return { optionIds: [], text: text ?? "" };
  }
  if (text !== undefined) throw fail("text", "Choose from the options");
  const ids = [...new Set(optionIds ?? [])];
  const valid = new Set(question.options.map((o) => o.id));
  if (ids.some((id) => !valid.has(id))) throw fail("optionIds", "Choose one of the options shown");
  if (question.type !== "multiple" && ids.length > 1) throw fail("optionIds", "Choose only one option");
  return { optionIds: ids, text: null };
}

/** An open attempt of the student's and one of its questions; 409 once it was submitted. */
async function openQuestion(db, userId, attemptId, questionId) {
  const attempt = await ownAttempt(db, userId, attemptId);
  if (attempt.status !== "in_progress") {
    throw conflict(attempt.timed_out ? "ATTEMPT_TIME_UP" : "ATTEMPT_SUBMITTED", attempt.timed_out ? "Time is up; your attempt was submitted" : "This attempt was already submitted");
  }
  const question = attempt.questions.find((q) => q.id === questionId);
  if (!question) throw notFound("Question not found in this attempt");
  return { attempt, question };
}

/** The saved answer to one question with the attempt's progress (the reply to every answer change). */
async function answerReply(db, attempt, questionId) {
  const row = (await db.query("SELECT * FROM attempt_answers WHERE attempt_id = $1 AND question_id = $2", [attempt.id, questionId])).rows[0];
  const answered = (await db.query(
    `SELECT COUNT(*)::int AS n FROM attempt_answers WHERE attempt_id = $1
       AND (cardinality(selected_option_ids) > 0 OR COALESCE(text_answer, '') <> '' OR cardinality(upload_asset_ids) > 0)`,
    [attempt.id]
  )).rows[0].n;
  return {
    questionId,
    answer: row ? answerOut(row, await answerFiles(db, [row])) : { optionIds: [], text: null, files: [] },
    answeredCount: answered,
    questionCount: attempt.questions.length,
    remainingSeconds: remainingSeconds(attempt),
  };
}

/** Saves (or clears) the answer to one question of an open attempt. */
async function saveAnswer(userId, attemptId, questionId, input) {
  return withTransaction(async (db) => {
    const { attempt, question } = await openQuestion(db, userId, attemptId, questionId);
    const answer = assertAnswerShape(question, input);
    await db.query(
      `INSERT INTO attempt_answers (attempt_id, question_id, selected_option_ids, text_answer)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (attempt_id, question_id) DO UPDATE SET selected_option_ids = EXCLUDED.selected_option_ids,
         text_answer = EXCLUDED.text_answer, answered_at = NOW()`,
      [attemptId, questionId, answer.optionIds, answer.text]
    );
    return answerReply(db, attempt, questionId);
  });
}

const uploadError = (status, code, message) => new AppError(status, code, message, [{ location: "body", field: "file", message }]);

/**
 * Adds an uploaded photo or video to the answer of an evidence question. The type is
 * detected from the file's content. The file is stored first and removed again if the
 * answer can't take it (attempt submitted meanwhile, too many files).
 */
async function addEvidence(userId, attemptId, questionId, file) {
  let key = null;
  try {
    const type = await detectFileType(file.path);
    if (!type || (type.kind !== "image" && type.kind !== "video")) {
      throw uploadError(400, "UNSUPPORTED_FILE_TYPE", "Upload a photo (JPEG, PNG or WebP) or a video (MP4, MOV or WebM).");
    }
    const max = EVIDENCE_LIMITS[type.kind];
    if (file.size > max) {
      const mb = Math.floor(max / 1048576);
      throw uploadError(413, "FILE_TOO_LARGE", type.kind === "video" ? `Videos can be at most ${mb} MB` : `Photos can be at most ${mb} MB`);
    }
    // Check before storing, so a wrong question or closed attempt costs no disk space.
    await withTransaction(async (db) => {
      const { question } = await openQuestion(db, userId, attemptId, questionId);
      if (question.type !== "upload") throw uploadError(400, "INVALID_ANSWER", "This question doesn't take uploads");
    });

    const id = crypto.randomUUID();
    const now = new Date();
    key = `evidence/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${id}.${type.ext}`;
    await storage.put(file.path, key);

    return await withTransaction(async (db) => {
      const { attempt, question } = await openQuestion(db, userId, attemptId, questionId);
      if (question.type !== "upload") throw uploadError(400, "INVALID_ANSWER", "This question doesn't take uploads");
      const current = (await db.query(
        "SELECT upload_asset_ids FROM attempt_answers WHERE attempt_id = $1 AND question_id = $2",
        [attemptId, questionId]
      )).rows[0]?.upload_asset_ids ?? [];
      if (current.length >= MAX_EVIDENCE_FILES) {
        throw uploadError(409, "TOO_MANY_FILES", `You can upload up to ${MAX_EVIDENCE_FILES} files for one question. Remove one to add another.`);
      }
      await db.query(
        `INSERT INTO media_assets (id, kind, original_name, mime_type, size_bytes, storage_driver, storage_key, uploaded_by, purpose)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'evidence')`,
        [id, type.kind, cleanFileName(file.originalname), type.mimeType, file.size, storage.name, key, userId]
      );
      await db.query(
        `INSERT INTO attempt_answers (attempt_id, question_id, upload_asset_ids) VALUES ($1, $2, ARRAY[$3::uuid])
         ON CONFLICT (attempt_id, question_id) DO UPDATE
           SET upload_asset_ids = attempt_answers.upload_asset_ids || $3::uuid, answered_at = NOW()`,
        [attemptId, questionId, id]
      );
      return answerReply(db, attempt, questionId);
    });
  } catch (err) {
    if (key) await storage.remove(key); // don't leave an orphan file behind
    throw err;
  } finally {
    await fs.rm(file.path, { force: true }); // no-op once moved into storage
  }
}

/** Removes one uploaded file from an open attempt's answer, and deletes it. */
async function removeEvidence(userId, attemptId, questionId, fileId) {
  let key = null;
  const reply = await withTransaction(async (db) => {
    const { attempt } = await openQuestion(db, userId, attemptId, questionId);
    const { rowCount } = await db.query(
      `UPDATE attempt_answers SET upload_asset_ids = array_remove(upload_asset_ids, $3::uuid), answered_at = NOW()
       WHERE attempt_id = $1 AND question_id = $2 AND $3::uuid = ANY(upload_asset_ids)`,
      [attemptId, questionId, fileId]
    );
    if (!rowCount) throw notFound("File not found");
    const { rows } = await db.query(
      "DELETE FROM media_assets WHERE id = $1 AND purpose = 'evidence' AND uploaded_by = $2 RETURNING storage_key",
      [fileId, userId]
    );
    key = rows[0]?.storage_key ?? null;
    return answerReply(db, attempt, questionId);
  });
  if (key) await storage.remove(key);
  return reply;
}


/** Submits an open attempt. Submitting one that already closed returns its current state. */
async function submitAttempt(userId, attemptId) {
  return withTransaction(async (db) => {
    let attempt = await ownAttempt(db, userId, attemptId);
    if (attempt.status !== "in_progress") {
      if (!attempt.timed_out) throw conflict("ATTEMPT_SUBMITTED", "This attempt was already submitted");
      return studentView(db, attempt);
    }
    attempt = await finaliseAttempt(db, attempt);
    return studentView(db, attempt);
  });
}

module.exports = { listForCourse, getForStudent, startAttempt, getAttempt, saveAnswer, addEvidence, removeEvidence, submitAttempt };
