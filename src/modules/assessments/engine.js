// Pure assessment rules: building an attempt, grading, what students may see, and
// whether a student may start another attempt. No database access here.
const crypto = require("crypto");
const { EVIDENCE_RULES } = require("../../lib/fileTypes");

/** Submissions are accepted this long after the deadline (network delays, clock skew). */
const GRACE_SECONDS = 30;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Fisher-Yates shuffle with a cryptographic random source (students can't predict order). */
function shuffle(items) {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * The frozen question list for a new attempt: questions drawn (if `questions_per_attempt`)
 * and shuffled as the assessment says. Each item keeps correct answers and points, so the
 * attempt can be graded later even if the question bank changes.
 * @param {object} assessment row
 * @param {{ id, type, prompt, explanation, points, options: { id, label, isCorrect }[] }[]} questions in assessment order
 */
function buildAttemptQuestions(assessment, questions) {
  let list = questions;
  if (assessment.questions_per_attempt && assessment.questions_per_attempt < list.length) {
    // Draw at random, then keep assessment order unless shuffling is on.
    const chosen = new Set(shuffle(list).slice(0, assessment.questions_per_attempt).map((q) => q.id));
    list = list.filter((q) => chosen.has(q.id));
  }
  if (assessment.shuffle_questions) list = shuffle(list);
  return list.map((q) => ({
    id: q.id,
    type: q.type,
    prompt: q.prompt,
    explanation: q.explanation ?? null,
    points: q.points,
    // True/false keeps True before False.
    options: assessment.shuffle_options && q.type !== "true_false" ? shuffle(q.options) : q.options,
  }));
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Grades one answer automatically. Written (`text`) answers need a person unless empty.
 * @returns {{ isCorrect: boolean | null, points: number | null }} null = needs manual grading
 */
function gradeAnswer(question, answer) {
  if (question.type === "upload") {
    // Evidence questions need at least one photo or video; a person marks it.
    if (!answer?.upload_asset_ids?.length) return { isCorrect: false, points: 0 };
    return { isCorrect: null, points: null };
  }
  if (question.type === "text") {
    if (!answer?.text_answer?.trim()) return { isCorrect: false, points: 0 };
    return { isCorrect: null, points: null };
  }
  const selected = answer?.selected_option_ids ?? [];
  const correct = question.options.filter((o) => o.isCorrect).map((o) => o.id);
  // single and true/false: exactly the one right option; multiple: exactly the right set.
  const ok = selected.length > 0 && sameSet(selected, correct);
  return { isCorrect: ok, points: ok ? question.points : 0 };
}

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * Totals for an attempt once every answer has points.
 * @param {{ points: number }[]} questions
 * @param {Map<string, { points_awarded: number | null }>} graded by question id
 * @param {number} passingScore percent
 */
function totals(questions, graded, passingScore) {
  const max = questions.reduce((s, q) => s + q.points, 0);
  const score = questions.reduce((s, q) => s + (graded.get(q.id)?.points_awarded ?? 0), 0);
  const percent = max ? round2((score / max) * 100) : 0;
  return { scorePoints: score, maxPoints: max, scorePercent: percent, passed: percent >= passingScore };
}

/** Question types a person marks (written answers and uploaded evidence). */
const MANUAL_TYPES = new Set(["text", "upload"]);

/**
 * An answer as the API returns it. `files` maps asset ids to the uploaded evidence
 * (see answerFiles in common.js).
 */
const answerOut = (a, files = new Map()) => ({
  optionIds: a.selected_option_ids,
  text: a.text_answer,
  files: (a.upload_asset_ids ?? []).map((id) => files.get(id)).filter(Boolean),
});

/** A question as shown while answering: no correct answers, no explanation. */
const questionForStudent = (q) => ({
  id: q.id,
  type: q.type,
  prompt: q.prompt,
  points: q.points,
  options: q.options.map((o) => ({ id: o.id, label: o.label })),
  // Evidence questions: how many files and how large.
  ...(q.type === "upload" && { upload: EVIDENCE_RULES }),
});

/** Whether a graded attempt's result may be shown to the student. */
const resultVisible = (attempt) =>
  attempt.status === "graded" && (attempt.result_visibility !== "none" || Boolean(attempt.results_released_at));

/**
 * What the student sees of their attempt, following the visibility rule in force when it started.
 * @param {object} attempt row
 * @param {object[]} answers rows
 * @param {Map<string, object>} [files] uploaded evidence by asset id
 */
function attemptForStudent(attempt, answers, files = new Map()) {
  const byQ = new Map(answers.map((a) => [a.question_id, a]));
  const base = {
    id: attempt.id,
    assessmentId: attempt.assessment_id,
    attemptNumber: attempt.attempt_number,
    status: attempt.status,
    startedAt: attempt.started_at,
    deadlineAt: attempt.deadline_at,
    submittedAt: attempt.submitted_at,
    timedOut: attempt.timed_out,
    isRetake: attempt.is_retake,
    questionCount: attempt.questions.length,
  };
  if (attempt.status === "in_progress") {
    return {
      ...base,
      questions: attempt.questions.map((q) => ({
        ...questionForStudent(q),
        answer: byQ.has(q.id) ? answerOut(byQ.get(q.id), files) : null,
      })),
    };
  }
  if (!resultVisible(attempt)) {
    return { ...base, result: null, resultMessage: attempt.status === "pending_review" ? "Your answers are being marked." : "Your result will be shown when it is released." };
  }
  const result = {
    scorePoints: attempt.score_points,
    maxPoints: attempt.max_points,
    scorePercent: Number(attempt.score_percent),
    passingScore: attempt.passing_score,
    passed: attempt.passed,
    gradedAt: attempt.graded_at,
  };
  const level = attempt.result_visibility;
  if (level !== "feedback" && level !== "answers") return { ...base, result };
  return {
    ...base,
    result,
    questions: attempt.questions.map((q) => {
      const a = byQ.get(q.id);
      return {
        ...questionForStudent(q),
        answer: a ? answerOut(a, files) : null,
        isCorrect: a?.is_correct ?? false,
        pointsAwarded: a?.points_awarded ?? 0,
        explanation: q.explanation,
        graderComment: a?.grader_comment ?? null,
        ...(level === "answers" && { correctOptionIds: q.options.filter((o) => o.isCorrect).map((o) => o.id) }),
      };
    }),
  };
}

/**
 * Whether a student may start an attempt now, and why not.
 *
 * Statuses: `available` (first attempt), `retake_available`, `in_progress` (resume it),
 * `awaiting_grading`, `passed`, `locked` (lessons not finished), `no_attempts_left`,
 * `waiting` (see `nextAvailableAt`), `deadline_passed`, `fee_required`, `no_access`,
 * `unavailable` (assessment not published).
 *
 * @param {object} p
 * @param {object} p.assessment row
 * @param {object[]} p.attempts the student's attempts, oldest first
 * @param {object | null} p.grant unused, unrevoked, unexpired retake grant
 * @param {object | null} [p.feeCredit] unused, unvoided retake-fee payment (pays the fee only)
 * @param {boolean} p.hasAccess active enrolment
 * @param {boolean} p.unlocked unlock rule satisfied
 * @param {Date} [p.now]
 */
function eligibility({ assessment, attempts, grant, feeCredit = null, hasAccess, unlocked, now = new Date() }) {
  const used = attempts.length;
  const allowed = assessment.max_attempts ?? null;
  const fee = assessment.retake_fee_minor ? { amountMinor: assessment.retake_fee_minor, currency: assessment.retake_fee_currency } : null;
  const submitted = attempts.filter((a) => a.status !== "in_progress");
  const failed = submitted.filter((a) => a.status === "graded" && a.passed === false);
  const firstFail = failed[0];
  const last = submitted[submitted.length - 1];
  const retakeDeadline =
    assessment.retake_window_days && firstFail
      ? new Date(new Date(firstFail.submitted_at).getTime() + assessment.retake_window_days * DAY_MS)
      : null;
  const out = (status, extra = {}) => ({
    status,
    canStart: status === "available" || status === "retake_available",
    attemptsUsed: used,
    attemptsAllowed: allowed,
    nextAvailableAt: null,
    retakeDeadline,
    retakeFee: fee,
    feeWaived: false,
    feePaid: false,
    // A recorded retake-fee payment not used yet (it pays the fee of the next retake).
    feeCreditAvailable: Boolean(fee && feeCredit),
    grant: grant ? { id: grant.id, waiveWait: grant.waive_wait, waiveFee: grant.waive_fee, expiresAt: grant.expires_at } : null,
    ...extra,
  });

  if (assessment.status !== "published") return out("unavailable");
  if (attempts.some((a) => a.status === "in_progress")) return out("in_progress");
  if (!hasAccess) return out("no_access");
  if (attempts.some((a) => a.status === "pending_review")) return out("awaiting_grading");
  if (attempts.some((a) => a.passed)) return out("passed");
  if (!unlocked) return out("locked");
  if (used === 0) return out("available");

  // Every later attempt is a retake. A result still hidden counts as failed for this.
  if (!grant) {
    if (allowed !== null && used >= allowed) return out("no_attempts_left");
    if (retakeDeadline && now > retakeDeadline) return out("deadline_passed");
  }
  if (assessment.retake_wait_hours && last && !grant?.waive_wait) {
    const next = new Date(new Date(last.submitted_at).getTime() + assessment.retake_wait_hours * HOUR_MS);
    if (now < next) return out("waiting", { nextAvailableAt: next });
  }
  if (fee && !grant?.waive_fee && !feeCredit) return out("fee_required");
  const feeWaived = Boolean(fee && grant?.waive_fee);
  return out("retake_available", { feeWaived, feePaid: Boolean(fee && !feeWaived && feeCredit) });
}

/** True when an open attempt is past its deadline (plus grace) and must be closed. */
const isOverdue = (attempt, now = new Date()) =>
  attempt.status === "in_progress" && attempt.deadline_at && now.getTime() > new Date(attempt.deadline_at).getTime() + GRACE_SECONDS * 1000;

module.exports = {
  GRACE_SECONDS,
  shuffle,
  buildAttemptQuestions,
  gradeAnswer,
  totals,
  questionForStudent,
  resultVisible,
  attemptForStudent,
  answerOut,
  MANUAL_TYPES,
  eligibility,
  isOverdue,
};
