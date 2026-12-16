// Question banks and their questions.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { badRequest, conflict, notFound } = require("../../lib/errors");
const { COURSE_TITLE_JOIN, likePattern } = require("./common");
const { assertActiveLanguage } = require("../../lib/translations");

const BANK_SELECT = `SELECT b.*, c.slug AS course_slug, ct.title AS course_title,
    (SELECT COUNT(*)::int FROM questions q WHERE q.bank_id = b.id) AS question_count,
    u.first_name AS created_by_first, u.last_name AS created_by_last
  FROM question_banks b
  LEFT JOIN courses c ON c.id = b.course_id
  ${COURSE_TITLE_JOIN}
  LEFT JOIN users u ON u.id = b.created_by`;

const toBank = (r) => ({
  id: r.id,
  title: r.title,
  description: r.description,
  course: r.course_id ? { id: r.course_id, slug: r.course_slug, title: r.course_title } : null,
  questionCount: r.question_count,
  createdBy: r.created_by ? { id: r.created_by, name: [r.created_by_first, r.created_by_last].filter(Boolean).join(" ") || null } : null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

async function listBanks({ q, courseId, page, pageSize, scope }) {
  const where = [];
  const values = [];
  if (scope) {
    values.push(scope.courseIds);
    where.push(scope.sql(`$${values.length}`));
  }
  if (q) {
    values.push(likePattern(q));
    where.push(`(b.title ILIKE $${values.length} OR b.description ILIKE $${values.length})`);
  }
  if (courseId) {
    values.push(courseId);
    where.push(`b.course_id = $${values.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await query(`SELECT COUNT(*)::int AS n FROM question_banks b ${whereSql}`, values)).rows[0].n;
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `${BANK_SELECT} ${whereSql} ORDER BY b.updated_at DESC, b.id LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(rows.map(toBank), total, { page, pageSize });
}

async function findBank(db, id) {
  const { rows } = await db.query(`${BANK_SELECT} WHERE b.id = $1`, [id]);
  if (!rows[0]) throw notFound("Question bank not found");
  return rows[0];
}

async function assertCourse(db, courseId) {
  if (!courseId) return;
  const { rows } = await db.query("SELECT 1 FROM courses WHERE id = $1", [courseId]);
  if (!rows[0]) throw badRequest("COURSE_NOT_FOUND", "Course not found", [{ location: "body", field: "courseId", message: "Course not found" }]);
}

/** Questions of the given banks (or ids) with options, in bank order. */
async function loadQuestions(db, { bankId, ids }) {
  const { rows } = await db.query(
    `SELECT q.*, b.title AS bank_title,
       COALESCE((SELECT json_agg(json_build_object('id', o.id, 'label', o.label, 'isCorrect', o.is_correct) ORDER BY o.position)
                 FROM question_options o WHERE o.question_id = q.id), '[]') AS options,
       (SELECT COUNT(*)::int FROM assessment_questions aq WHERE aq.question_id = q.id) AS used_in
     FROM questions q JOIN question_banks b ON b.id = q.bank_id
     WHERE ${bankId ? "q.bank_id = $1" : "q.id = ANY($1::uuid[])"}
     ORDER BY q.position, q.created_at`,
    [bankId ?? ids]
  );
  return rows;
}

const toQuestion = (r) => ({
  id: r.id,
  bankId: r.bank_id,
  bankTitle: r.bank_title,
  type: r.type,
  prompt: r.prompt,
  explanation: r.explanation,
  points: r.points,
  position: r.position,
  options: r.options,
  // Other languages: { "<code>": { prompt, explanation, options: [labels by position] } }
  translations: r.translations ?? {},
  usedInAssessments: r.used_in,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

async function getBank(id) {
  const db = { query };
  const bank = await findBank(db, id);
  const questions = await loadQuestions(db, { bankId: id });
  return { ...toBank(bank), questions: questions.map(toQuestion) };
}

const bankAudit = (r) => ({ title: r.title, description: r.description, courseId: r.course_id });

async function createBank(actor, { title, description, courseId }, ctx) {
  return withTransaction(async (db) => {
    await assertCourse(db, courseId);
    const { rows } = await db.query(
      "INSERT INTO question_banks (title, description, course_id, created_by) VALUES ($1, $2, $3, $4) RETURNING id",
      [title, description ?? null, courseId ?? null, actor.id]
    );
    const bank = await findBank(db, rows[0].id);
    await audit(db, { actor, action: "question_bank.created", entityType: "question_bank", entityId: bank.id, after: bankAudit(bank), ctx });
    return { ...toBank(bank), questions: [] };
  });
}

async function updateBank(actor, id, patch, ctx) {
  await withTransaction(async (db) => {
    const before = await findBank(db, id);
    if (patch.courseId !== undefined) await assertCourse(db, patch.courseId);
    await db.query(
      `UPDATE question_banks SET
         title = COALESCE($2, title),
         description = CASE WHEN $3 THEN $4 ELSE description END,
         course_id = CASE WHEN $5 THEN $6::uuid ELSE course_id END
       WHERE id = $1`,
      [id, patch.title ?? null, patch.description !== undefined, patch.description ?? null, patch.courseId !== undefined, patch.courseId ?? null]
    );
    const after = await findBank(db, id);
    await audit(db, { actor, action: "question_bank.updated", entityType: "question_bank", entityId: id, before: bankAudit(before), after: bankAudit(after), ctx });
  });
  return getBank(id);
}

async function deleteBank(actor, id, ctx) {
  await withTransaction(async (db) => {
    const bank = await findBank(db, id);
    const used = (await db.query(
      "SELECT COUNT(*)::int AS n FROM assessment_questions aq JOIN questions q ON q.id = aq.question_id WHERE q.bank_id = $1",
      [id]
    )).rows[0].n;
    if (used) throw conflict("BANK_IN_USE", "Questions from this bank are used in assessments. Remove them from those assessments first.");
    await db.query("DELETE FROM question_banks WHERE id = $1", [id]);
    await audit(db, { actor, action: "question_bank.deleted", entityType: "question_bank", entityId: id, before: bankAudit(bank), ctx });
  });
}

const optionError = (message) => badRequest("INVALID_OPTIONS", message, [{ location: "body", field: "options", message }]);

/**
 * The options to store for a question, checked against its type.
 * true_false questions take `correctAnswer` (true/false) and get options True and False.
 */
function optionsFor(type, { options, correctAnswer }) {
  if (type === "text" || type === "upload") return [];
  if (type === "true_false") {
    if (typeof correctAnswer !== "boolean") {
      throw badRequest("INVALID_OPTIONS", "Say whether the statement is true or false", [
        { location: "body", field: "correctAnswer", message: "Choose True or False" },
      ]);
    }
    return [
      { label: "True", isCorrect: correctAnswer },
      { label: "False", isCorrect: !correctAnswer },
    ];
  }
  if (!options || options.length < 2) throw optionError("Add at least two options");
  const correct = options.filter((o) => o.isCorrect).length;
  if (type === "single" && correct !== 1) throw optionError("Mark exactly one option as correct");
  if (type === "multiple" && correct < 1) throw optionError("Mark at least one option as correct");
  const labels = options.map((o) => o.label.toLowerCase());
  if (new Set(labels).size !== labels.length) throw optionError("Options must be different from each other");
  return options;
}

async function writeOptions(db, questionId, options) {
  await db.query("DELETE FROM question_options WHERE question_id = $1", [questionId]);
  for (const [i, o] of options.entries()) {
    await db.query("INSERT INTO question_options (question_id, label, is_correct, position) VALUES ($1, $2, $3, $4)", [
      questionId, o.label, o.isCorrect, i,
    ]);
  }
}

async function findQuestion(db, bankId, questionId) {
  const rows = await loadQuestions(db, { ids: [questionId] });
  if (!rows[0] || rows[0].bank_id !== bankId) throw notFound("Question not found in this bank");
  return rows[0];
}

const questionAudit = (q) => ({ type: q.type, prompt: q.prompt, explanation: q.explanation, points: q.points, options: q.options });

async function createQuestion(actor, bankId, input, ctx) {
  return withTransaction(async (db) => {
    await findBank(db, bankId);
    const options = optionsFor(input.type, input);
    const position = (await db.query("SELECT COALESCE(MAX(position) + 1, 0) AS p FROM questions WHERE bank_id = $1", [bankId])).rows[0].p;
    const { rows } = await db.query(
      `INSERT INTO questions (bank_id, type, prompt, explanation, points, position, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [bankId, input.type, input.prompt, input.explanation ?? null, input.points ?? 1, position, actor.id]
    );
    await writeOptions(db, rows[0].id, options);
    await db.query("UPDATE question_banks SET updated_at = NOW() WHERE id = $1", [bankId]);
    const question = await findQuestion(db, bankId, rows[0].id);
    await audit(db, { actor, action: "question.created", entityType: "question", entityId: question.id, after: { bankId, ...questionAudit(question) }, ctx });
    return toQuestion(question);
  });
}

/**
 * Edits a question. Attempts already started keep their own copy, so a change only
 * affects attempts started afterwards. Changing `type` or the answers needs the full
 * set of options (or `correctAnswer` for true/false).
 */
async function updateQuestion(actor, bankId, questionId, patch, ctx) {
  return withTransaction(async (db) => {
    const before = await findQuestion(db, bankId, questionId);
    const type = patch.type ?? before.type;
    const answersChanged = patch.type !== undefined || patch.options !== undefined || patch.correctAnswer !== undefined;
    if (answersChanged) {
      if (type === before.type && type === "true_false" && patch.correctAnswer === undefined) {
        throw badRequest("INVALID_OPTIONS", "Say whether the statement is true or false", [
          { location: "body", field: "correctAnswer", message: "Choose True or False" },
        ]);
      }
      const options = optionsFor(type, patch);
      await writeOptions(db, questionId, options);
      // Translated option labels follow positions: drop them when the number of options changed.
      if (options.length !== before.options.length || type !== before.type) {
        await db.query(
          `UPDATE questions SET translations = COALESCE((SELECT jsonb_object_agg(k, v - 'options') FROM jsonb_each(translations) AS e(k, v)), '{}'::jsonb)
           WHERE id = $1`,
          [questionId]
        );
      }
    }
    await db.query(
      `UPDATE questions SET type = $2, prompt = COALESCE($3, prompt),
         explanation = CASE WHEN $4 THEN $5 ELSE explanation END, points = COALESCE($6, points)
       WHERE id = $1`,
      [questionId, type, patch.prompt ?? null, patch.explanation !== undefined, patch.explanation ?? null, patch.points ?? null]
    );
    await db.query("UPDATE question_banks SET updated_at = NOW() WHERE id = $1", [bankId]);
    const after = await findQuestion(db, bankId, questionId);
    await audit(db, { actor, action: "question.updated", entityType: "question", entityId: questionId, before: questionAudit(before), after: questionAudit(after), ctx });
    return toQuestion(after);
  });
}

async function deleteQuestion(actor, bankId, questionId, ctx) {
  await withTransaction(async (db) => {
    const question = await findQuestion(db, bankId, questionId);
    if (question.used_in) {
      throw conflict("QUESTION_IN_USE", "This question is used in an assessment. Remove it from the assessment first.");
    }
    await db.query("DELETE FROM questions WHERE id = $1", [questionId]);
    await audit(db, { actor, action: "question.deleted", entityType: "question", entityId: questionId, before: { bankId, ...questionAudit(question) }, ctx });
  });
}

/**
 * Saves a question in another language: prompt, explanation and option labels (in the
 * options' order). An empty prompt removes the translation.
 */
async function saveQuestionTranslation(actor, bankId, questionId, lang, { prompt, explanation, options }, ctx) {
  return withTransaction(async (db) => {
    await assertActiveLanguage(db, lang);
    const before = await findQuestion(db, bankId, questionId);
    const empty = !prompt?.trim();
    let labels;
    if (!empty && before.type !== "text" && before.type !== "upload" && before.type !== "true_false") {
      labels = (options ?? []).map((o) => (o ?? "").trim());
      if (labels.length !== before.options.length || labels.some((l) => !l)) {
        throw badRequest("INVALID_OPTIONS", "Translate every option", [{ location: "body", field: "options", message: "Translate every option" }]);
      }
    }
    const value = empty ? null : { prompt: prompt.trim(), explanation: explanation?.trim() || null, ...(labels ? { options: labels } : {}) };
    await db.query(
      empty ? "UPDATE questions SET translations = translations - $2 WHERE id = $1"
        : "UPDATE questions SET translations = jsonb_set(translations, ARRAY[$2], $3::jsonb) WHERE id = $1",
      empty ? [questionId, lang] : [questionId, lang, JSON.stringify(value)]
    );
    await db.query("UPDATE question_banks SET updated_at = NOW() WHERE id = $1", [bankId]);
    await audit(db, {
      actor, action: empty ? "question.translation_deleted" : "question.translation_saved", entityType: "question", entityId: questionId,
      before: { language: lang, ...(before.translations?.[lang] ?? {}) }, after: value && { language: lang, ...value }, ctx,
    });
    return toQuestion(await findQuestion(db, bankId, questionId));
  });
}

/** Sets the order of a bank's questions. `questionIds` must list every question once. */
async function reorderQuestions(actor, bankId, questionIds, ctx) {
  await withTransaction(async (db) => {
    await findBank(db, bankId);
    const current = (await db.query("SELECT id FROM questions WHERE bank_id = $1", [bankId])).rows.map((r) => r.id);
    if (current.length !== questionIds.length || !current.every((id) => questionIds.includes(id))) {
      throw badRequest("ORDER_MISMATCH", "List every question of the bank exactly once", [
        { location: "body", field: "questionIds", message: "List every question of the bank exactly once" },
      ]);
    }
    for (const [i, id] of questionIds.entries()) await db.query("UPDATE questions SET position = $2 WHERE id = $1", [id, i]);
    await audit(db, { actor, action: "question_bank.reordered", entityType: "question_bank", entityId: bankId, after: { questionIds }, ctx });
  });
  return getBank(bankId);
}

module.exports = {
  listBanks,
  getBank,
  createBank,
  updateBank,
  deleteBank,
  createQuestion,
  updateQuestion,
  deleteQuestion,
  reorderQuestions,
  saveQuestionTranslation,
  loadQuestions,
  toQuestion,
};
