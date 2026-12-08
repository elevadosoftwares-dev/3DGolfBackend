// Admin: assessments, their questions, publishing, results release and retake overrides.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { badRequest, conflict, notFound } = require("../../lib/errors");
const { loadQuestions, toQuestion } = require("./banks.service");
const { COURSE_TITLE_JOIN, likePattern, personName, loadEligibility, closeOverdueFor } = require("./common");
const { issueAfterPass } = require("../certificates/certificates.service");
const notify = require("../notifications/notify");
const { assertActiveLanguage } = require("../../lib/translations");
const { scopeWhere } = require("../../lib/scope");

const SELECT_SQL = `SELECT a.*, c.slug AS course_slug, c.status AS course_status, ct.title AS course_title,
    mt.title AS module_title,
    (SELECT COUNT(*)::int FROM assessment_questions aq WHERE aq.assessment_id = a.id) AS question_count,
    (SELECT COALESCE(SUM(q.points), 0)::int FROM assessment_questions aq JOIN questions q ON q.id = aq.question_id
       WHERE aq.assessment_id = a.id) AS total_points,
    st.attempts, st.students, st.graded, st.passed, st.pending_review, st.average_percent
  FROM assessments a
  JOIN courses c ON c.id = a.course_id
  ${COURSE_TITLE_JOIN}
  LEFT JOIN module_translations mt ON mt.module_id = a.module_id AND mt.language_code = c.fallback_language_code
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS attempts, COUNT(DISTINCT t.user_id)::int AS students,
      COUNT(*) FILTER (WHERE t.status = 'graded')::int AS graded,
      COUNT(*) FILTER (WHERE t.passed)::int AS passed,
      COUNT(*) FILTER (WHERE t.status = 'pending_review')::int AS pending_review,
      ROUND(AVG(t.score_percent) FILTER (WHERE t.status = 'graded'), 2) AS average_percent
    FROM assessment_attempts t WHERE t.assessment_id = a.id
  ) st ON TRUE`;

function toAssessment(r) {
  return {
    id: r.id,
    title: r.title,
    instructions: r.instructions,
    // Other languages: { "<code>": { title, instructions } }
    translations: r.translations ?? {},
    status: r.status,
    course: { id: r.course_id, slug: r.course_slug, title: r.course_title, status: r.course_status },
    module: r.module_id ? { id: r.module_id, title: r.module_title } : null,
    isRequired: r.is_required,
    unlockRule: r.unlock_rule,
    passingScore: r.passing_score,
    timeLimitMinutes: r.time_limit_minutes,
    maxAttempts: r.max_attempts,
    questionsPerAttempt: r.questions_per_attempt,
    shuffleQuestions: r.shuffle_questions,
    shuffleOptions: r.shuffle_options,
    resultVisibility: r.result_visibility,
    retake: {
      waitHours: r.retake_wait_hours,
      windowDays: r.retake_window_days,
      fee: r.retake_fee_minor ? { amountMinor: r.retake_fee_minor, currency: r.retake_fee_currency } : null,
    },
    questionCount: r.question_count,
    totalPoints: r.total_points,
    stats: {
      attempts: r.attempts ?? 0,
      students: r.students ?? 0,
      graded: r.graded ?? 0,
      passed: r.passed ?? 0,
      pendingReview: r.pending_review ?? 0,
      passRate: r.graded ? Math.round((r.passed / r.graded) * 100) : null,
      averagePercent: r.average_percent === null || r.average_percent === undefined ? null : Number(r.average_percent),
    },
    publishedAt: r.published_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// Settings and their columns (API name -> column).
const SETTINGS = {
  title: "title",
  instructions: "instructions",
  moduleId: "module_id",
  isRequired: "is_required",
  unlockRule: "unlock_rule",
  passingScore: "passing_score",
  timeLimitMinutes: "time_limit_minutes",
  maxAttempts: "max_attempts",
  questionsPerAttempt: "questions_per_attempt",
  shuffleQuestions: "shuffle_questions",
  shuffleOptions: "shuffle_options",
  resultVisibility: "result_visibility",
  retakeWaitHours: "retake_wait_hours",
  retakeWindowDays: "retake_window_days",
};

const auditShape = (r) => ({
  ...Object.fromEntries(Object.entries(SETTINGS).map(([k, col]) => [k, r[col]])),
  status: r.status,
  retakeFee: r.retake_fee_minor ? { amountMinor: r.retake_fee_minor, currency: r.retake_fee_currency } : null,
});

function buildFilters({ q, courseId, status, courseIds }) {
  const where = [];
  const values = [];
  scopeWhere(courseIds, "a.course_id", where, values);
  if (q) {
    values.push(likePattern(q));
    where.push(`(a.title ILIKE $${values.length} OR ct.title ILIKE $${values.length})`);
  }
  if (courseId) {
    values.push(courseId);
    where.push(`a.course_id = $${values.length}`);
  }
  if (status) {
    values.push(status);
    where.push(`a.status = $${values.length}`);
  }
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

async function listAssessments({ page, pageSize, ...filters }) {
  const { whereSql, values } = buildFilters(filters);
  const total = (await query(
    `SELECT COUNT(*)::int AS n FROM assessments a JOIN courses c ON c.id = a.course_id ${COURSE_TITLE_JOIN} ${whereSql}`,
    values
  )).rows[0].n;
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `${SELECT_SQL} ${whereSql} ORDER BY a.updated_at DESC, a.id LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(rows.map(toAssessment), total, { page, pageSize });
}

async function findAssessment(db, id, lock = false) {
  if (lock) {
    const locked = await db.query("SELECT id FROM assessments WHERE id = $1 FOR UPDATE", [id]);
    if (!locked.rows[0]) throw notFound("Assessment not found");
  }
  const { rows } = await db.query(`${SELECT_SQL} WHERE a.id = $1`, [id]);
  if (!rows[0]) throw notFound("Assessment not found");
  return rows[0];
}

async function questionsOf(db, id) {
  const ids = (await db.query("SELECT question_id FROM assessment_questions WHERE assessment_id = $1 ORDER BY position", [id])).rows.map(
    (r) => r.question_id
  );
  const byId = new Map((await loadQuestions(db, { ids })).map((q) => [q.id, q]));
  return ids.map((qid) => toQuestion(byId.get(qid)));
}

async function getAssessment(id) {
  const db = { query };
  const row = await findAssessment(db, id);
  return { ...toAssessment(row), questions: await questionsOf(db, id) };
}

const fieldError = (code, field, message) => badRequest(code, message, [{ location: "body", field, message }]);

async function assertModule(db, courseId, moduleId) {
  if (!moduleId) return;
  const { rows } = await db.query("SELECT 1 FROM course_modules WHERE id = $1 AND course_id = $2", [moduleId, courseId]);
  if (!rows[0]) throw fieldError("MODULE_NOT_FOUND", "moduleId", "Module not found in this course");
}

/** Rules that must hold before students can take the assessment. */
function assertPublishable(row) {
  if (!row.question_count) throw conflict("NO_QUESTIONS", "Add at least one question before publishing");
  if (row.questions_per_attempt && row.questions_per_attempt > row.question_count) {
    throw conflict("NOT_ENOUGH_QUESTIONS", `Questions per attempt (${row.questions_per_attempt}) is more than the ${row.question_count} questions added`);
  }
}

/** Retake fee: both amount and currency, or `null` to remove it. */
function feeColumns(fee) {
  if (fee === undefined) return null;
  if (fee === null) return { minor: null, currency: null };
  return { minor: fee.amountMinor, currency: fee.currency };
}

async function createAssessment(actor, input, ctx) {
  return withTransaction(async (db) => {
    const course = (await db.query("SELECT * FROM courses WHERE id = $1", [input.courseId])).rows[0];
    if (!course) throw fieldError("COURSE_NOT_FOUND", "courseId", "Course not found");
    await assertModule(db, input.courseId, input.moduleId);
    const cols = ["course_id", "created_by"];
    const vals = [input.courseId, actor.id];
    for (const [key, col] of Object.entries(SETTINGS)) {
      if (input[key] !== undefined) {
        cols.push(col);
        vals.push(input[key]);
      }
    }
    const fee = feeColumns(input.retakeFee);
    if (fee) {
      cols.push("retake_fee_minor", "retake_fee_currency");
      vals.push(fee.minor, fee.currency);
    }
    const { rows } = await db.query(
      `INSERT INTO assessments (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
      vals
    );
    const row = await findAssessment(db, rows[0].id);
    await audit(db, { actor, action: "assessment.created", entityType: "assessment", entityId: row.id, after: { courseId: row.course_id, ...auditShape(row) }, ctx });
    return { ...toAssessment(row), questions: [] };
  });
}

/**
 * Changes settings. Attempts already started keep the passing score and result
 * visibility they started with; everything else applies from now on.
 */
async function updateAssessment(actor, id, patch, ctx) {
  await withTransaction(async (db) => {
    const before = await findAssessment(db, id, true);
    if (before.status === "archived") throw conflict("ASSESSMENT_ARCHIVED", "Restore the assessment before changing it");
    if (patch.moduleId) await assertModule(db, before.course_id, patch.moduleId);
    const sets = [];
    const vals = [id];
    for (const [key, col] of Object.entries(SETTINGS)) {
      if (patch[key] !== undefined) {
        vals.push(patch[key]);
        sets.push(`${col} = $${vals.length}`);
      }
    }
    const fee = feeColumns(patch.retakeFee);
    if (fee) {
      vals.push(fee.minor, fee.currency);
      sets.push(`retake_fee_minor = $${vals.length - 1}`, `retake_fee_currency = $${vals.length}`);
    }
    if (sets.length) await db.query(`UPDATE assessments SET ${sets.join(", ")} WHERE id = $1`, vals);
    const after = await findAssessment(db, id);
    if (after.status === "published") assertPublishable(after);
    await audit(db, { actor, action: "assessment.updated", entityType: "assessment", entityId: id, before: auditShape(before), after: auditShape(after), ctx });
  });
  return getAssessment(id);
}

/** Saves the title and instructions in another language (both empty = remove it). */
async function saveTranslation(actor, id, lang, { title, instructions }, ctx) {
  await withTransaction(async (db) => {
    await assertActiveLanguage(db, lang);
    const before = await findAssessment(db, id, true);
    const clean = { title: title?.trim() || null, instructions: instructions?.trim() || null };
    const empty = !clean.title && !clean.instructions;
    await db.query(
      empty ? "UPDATE assessments SET translations = translations - $2 WHERE id = $1"
        : "UPDATE assessments SET translations = jsonb_set(translations, ARRAY[$2], $3::jsonb) WHERE id = $1",
      empty ? [id, lang] : [id, lang, JSON.stringify(clean)]
    );
    await audit(db, {
      actor, action: empty ? "assessment.translation_deleted" : "assessment.translation_saved", entityType: "assessment", entityId: id,
      before: { language: lang, ...(before.translations?.[lang] ?? {}) }, after: empty ? null : { language: lang, ...clean }, ctx,
    });
  });
  return getAssessment(id);
}

/** Replaces the assessment's question list (in order). */
async function setQuestions(actor, id, questionIds, ctx) {
  await withTransaction(async (db) => {
    const before = await findAssessment(db, id, true);
    if (before.status === "archived") throw conflict("ASSESSMENT_ARCHIVED", "Restore the assessment before changing it");
    if (new Set(questionIds).size !== questionIds.length) throw fieldError("DUPLICATE_QUESTIONS", "questionIds", "A question can only be added once");
    const found = await loadQuestions(db, { ids: questionIds });
    const missing = questionIds.filter((qid) => !found.some((q) => q.id === qid));
    if (missing.length) throw badRequest("QUESTION_NOT_FOUND", "Some questions were not found", missing.map((qid) => ({ location: "body", field: "questionIds", message: `Question ${qid} not found` })));
    const previous = (await db.query("SELECT question_id FROM assessment_questions WHERE assessment_id = $1 ORDER BY position", [id])).rows.map((r) => r.question_id);
    await db.query("DELETE FROM assessment_questions WHERE assessment_id = $1", [id]);
    for (const [i, qid] of questionIds.entries()) {
      await db.query("INSERT INTO assessment_questions (assessment_id, question_id, position) VALUES ($1, $2, $3)", [id, qid, i]);
    }
    await db.query("UPDATE assessments SET updated_at = NOW() WHERE id = $1", [id]);
    const after = await findAssessment(db, id);
    if (after.status === "published") assertPublishable(after);
    await audit(db, { actor, action: "assessment.questions_changed", entityType: "assessment", entityId: id, before: { questionIds: previous }, after: { questionIds }, ctx });
  });
  return getAssessment(id);
}

async function changeStatus(actor, id, to, ctx) {
  await withTransaction(async (db) => {
    const before = await findAssessment(db, id, true);
    if (before.status === to) {
      const codes = { published: "ALREADY_PUBLISHED", draft: "NOT_PUBLISHED", archived: "ALREADY_ARCHIVED" };
      throw conflict(codes[to], `The assessment is already ${to === "draft" ? "a draft" : to}`);
    }
    if (to === "published") {
      assertPublishable(before);
      if (before.course_status === "archived") throw conflict("COURSE_ARCHIVED", "The course is archived");
    }
    await db.query(
      `UPDATE assessments SET status = $2::varchar, published_at = CASE WHEN $2::varchar = 'published' THEN COALESCE(published_at, NOW()) ELSE published_at END
       WHERE id = $1`,
      [id, to]
    );
    const action = { published: "assessment.published", draft: "assessment.unpublished", archived: "assessment.archived" }[to];
    await audit(db, { actor, action, entityType: "assessment", entityId: id, before: { status: before.status }, after: { status: to }, ctx });
  });
  return getAssessment(id);
}

/** Deletes an assessment nobody has attempted. Otherwise archive it to keep the records. */
async function deleteAssessment(actor, id, ctx) {
  await withTransaction(async (db) => {
    const row = await findAssessment(db, id, true);
    if (row.attempts) throw conflict("ASSESSMENT_HAS_ATTEMPTS", "Students have taken this assessment. Archive it instead to keep their results.");
    await db.query("DELETE FROM assessments WHERE id = $1", [id]);
    await audit(db, { actor, action: "assessment.deleted", entityType: "assessment", entityId: id, before: { courseId: row.course_id, ...auditShape(row) }, ctx });
  });
}

/** Shows the results of graded attempts that were hidden (visibility `none`). */
async function releaseResults(actor, id, ctx) {
  return withTransaction(async (db) => {
    await findAssessment(db, id, true);
    const { rowCount, rows } = await db.query(
      `UPDATE assessment_attempts SET results_released_at = NOW()
       WHERE assessment_id = $1 AND status = 'graded' AND result_visibility = 'none' AND results_released_at IS NULL
       RETURNING *`,
      [id]
    );
    for (const attempt of rows) {
      await issueAfterPass(db, attempt);
      await notify.assessmentResult(db, attempt);
    }
    await audit(db, { actor, action: "assessment.results_released", entityType: "assessment", entityId: id, after: { attempts: rowCount }, ctx });
    return { released: rowCount };
  });
}

// ---- Retake overrides -----------------------------------------------------

const GRANT_SELECT = `SELECT g.*, u.email, u.first_name, u.last_name, gb.first_name AS granted_by_first, gb.last_name AS granted_by_last,
    t.id AS used_attempt_id, t.attempt_number AS used_attempt_number
  FROM retake_grants g
  JOIN users u ON u.id = g.user_id
  LEFT JOIN users gb ON gb.id = g.granted_by
  LEFT JOIN assessment_attempts t ON t.retake_grant_id = g.id`;

function grantStatus(g) {
  if (g.used_at) return "used";
  if (g.revoked_at) return "revoked";
  if (g.expires_at && g.expires_at <= new Date()) return "expired";
  return "active";
}

const toGrant = (g) => ({
  id: g.id,
  assessmentId: g.assessment_id,
  student: { id: g.user_id, email: g.email, firstName: g.first_name, lastName: g.last_name },
  status: grantStatus(g),
  waiveWait: g.waive_wait,
  waiveFee: g.waive_fee,
  expiresAt: g.expires_at,
  reason: g.reason,
  grantedBy: g.granted_by ? { id: g.granted_by, name: personName(g.granted_by_first, g.granted_by_last) } : null,
  createdAt: g.created_at,
  usedAt: g.used_at,
  usedAttempt: g.used_attempt_id ? { id: g.used_attempt_id, attemptNumber: g.used_attempt_number } : null,
  revokedAt: g.revoked_at,
});

async function listGrants(id, { userId }) {
  await findAssessment({ query }, id);
  const values = [id];
  let userSql = "";
  if (userId) {
    values.push(userId);
    userSql = "AND g.user_id = $2";
  }
  const { rows } = await query(`${GRANT_SELECT} WHERE g.assessment_id = $1 ${userSql} ORDER BY g.created_at DESC`, values);
  return { data: rows.map(toGrant) };
}

/**
 * Lets a student take one more attempt beyond the rules: it ignores the attempt limit and
 * retake deadline, and optionally the waiting period and fee. Used when the attempt starts.
 */
async function grantRetake(actor, id, { userId, waiveWait, waiveFee, expiresAt, reason }, ctx) {
  return withTransaction(async (db) => {
    const assessment = await findAssessment(db, id, true);
    const enrolment = (await db.query("SELECT 1 FROM enrolments WHERE user_id = $1 AND course_id = $2", [userId, assessment.course_id])).rows[0];
    if (!enrolment) throw fieldError("NOT_ENROLLED", "userId", "This student is not enrolled in the course");
    if (expiresAt && expiresAt <= new Date()) throw fieldError("VALIDATION_ERROR", "expiresAt", "Choose a date in the future");
    const existing = (await db.query(
      `SELECT 1 FROM retake_grants WHERE assessment_id = $1 AND user_id = $2 AND used_at IS NULL AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > NOW())`,
      [id, userId]
    )).rows[0];
    if (existing) throw conflict("GRANT_EXISTS", "This student already has an unused retake override. Revoke it first.");
    const { rows } = await db.query(
      `INSERT INTO retake_grants (assessment_id, user_id, waive_wait, waive_fee, expires_at, reason, granted_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [id, userId, waiveWait, waiveFee, expiresAt ?? null, reason, actor.id]
    );
    const grant = (await db.query(`${GRANT_SELECT} WHERE g.id = $1`, [rows[0].id])).rows[0];
    await audit(db, {
      actor, action: "retake.granted", entityType: "assessment", entityId: id,
      after: { grantId: grant.id, userId, waiveWait, waiveFee, expiresAt: expiresAt ?? null, reason }, ctx,
    });
    await notify.retakeGranted(db, { id: grant.id, assessment_id: id, user_id: userId, expires_at: expiresAt ?? null });
    return toGrant(grant);
  });
}

async function revokeGrant(actor, id, grantId, ctx) {
  return withTransaction(async (db) => {
    const grant = (await db.query("SELECT * FROM retake_grants WHERE id = $1 AND assessment_id = $2 FOR UPDATE", [grantId, id])).rows[0];
    if (!grant) throw notFound("Retake override not found");
    if (grant.used_at) throw conflict("GRANT_USED", "This override has already been used");
    if (grant.revoked_at) throw conflict("GRANT_REVOKED", "This override was already revoked");
    await db.query("UPDATE retake_grants SET revoked_at = NOW() WHERE id = $1", [grantId]);
    await audit(db, { actor, action: "retake.grant_revoked", entityType: "assessment", entityId: id, after: { grantId, userId: grant.user_id }, ctx });
    return toGrant((await db.query(`${GRANT_SELECT} WHERE g.id = $1`, [grantId])).rows[0]);
  });
}

/** What the student would see: can they start an attempt now, and if not, why. */
async function studentEligibility(id, userId) {
  return withTransaction(async (db) => {
    const assessment = await findAssessment(db, id);
    await closeOverdueFor(db, id, userId);
    const { result, enrolment } = await loadEligibility(db, assessment, userId);
    if (!enrolment) throw notFound("This student is not enrolled in the course");
    return result;
  });
}

module.exports = {
  saveTranslation,
  listAssessments,
  getAssessment,
  createAssessment,
  updateAssessment,
  setQuestions,
  publish: (actor, id, ctx) => changeStatus(actor, id, "published", ctx),
  unpublish: (actor, id, ctx) => changeStatus(actor, id, "draft", ctx),
  archive: (actor, id, ctx) => changeStatus(actor, id, "archived", ctx),
  deleteAssessment,
  releaseResults,
  listGrants,
  grantRetake,
  revokeGrant,
  studentEligibility,
};
