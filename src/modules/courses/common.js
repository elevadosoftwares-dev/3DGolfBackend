// Helpers shared by the course services.
const { audit } = require("../../lib/audit");
const { badRequest, notFound } = require("../../lib/errors");
const { loadDraft, hydrateDraft } = require("./draft");

/** Content can only be written in languages that exist and are active. */
async function assertLanguageActive(db, code, field = "languageCode") {
  const { rows } = await db.query("SELECT is_active FROM languages WHERE code = $1", [code]);
  if (!rows[0] || !rows[0].is_active) {
    throw badRequest("LANGUAGE_NOT_AVAILABLE", `Language "${code}" does not exist or is not active`, [
      { location: "body", field, message: "Choose an active language" },
    ]);
  }
}

/**
 * Checks that `id` is an uploaded file of one of `kinds`. With `language`, the file must be
 * filed under that language or Shared (each language has its own videos and documents).
 */
async function assertAsset(db, id, kinds, field, { language } = {}) {
  if (!id) return;
  const { rows } = await db.query(
    `SELECT a.kind, a.language_code, l.name AS language_name
     FROM media_assets a LEFT JOIN languages l ON l.code = a.language_code
     WHERE a.id = $1 AND a.purpose = 'content'`,
    [id]
  );
  if (!rows[0]) {
    throw badRequest("ASSET_NOT_FOUND", "File not found in the media library", [{ location: "body", field, message: "File not found" }]);
  }
  if (!kinds.includes(rows[0].kind)) {
    throw badRequest("WRONG_FILE_KIND", `Expected a ${kinds.join(" or ")} file`, [
      { location: "body", field, message: `This is a ${rows[0].kind}; expected ${kinds.join(" or ")}` },
    ]);
  }
  if (language && rows[0].language_code && rows[0].language_code !== language) {
    const message = `This file is in the ${rows[0].language_name} library. Choose a file in this language or in Shared, or move the file first.`;
    throw badRequest("WRONG_LANGUAGE", message, [{ location: "body", field, message }]);
  }
}

/** Locks the course row for this transaction (serialises edits) and returns it. */
async function lockCourse(db, courseId) {
  const { rows } = await db.query("SELECT * FROM courses WHERE id = $1 FOR UPDATE", [courseId]);
  if (!rows[0]) throw notFound("Course not found");
  return rows[0];
}

/** Marks the draft as changed since the last publish. */
const touch = (db, courseId) => db.query("UPDATE courses SET content_updated_at = NOW() WHERE id = $1", [courseId]);

async function getModuleRow(db, courseId, moduleId) {
  const { rows } = await db.query("SELECT * FROM course_modules WHERE id = $1 AND course_id = $2", [moduleId, courseId]);
  if (!rows[0]) throw notFound("Module not found in this course");
  return rows[0];
}

async function getLessonRow(db, courseId, lessonId) {
  const { rows } = await db.query(
    `SELECT l.* FROM lessons l JOIN course_modules m ON m.id = l.module_id
     WHERE l.id = $1 AND m.course_id = $2`,
    [lessonId, courseId]
  );
  if (!rows[0]) throw notFound("Lesson not found in this course");
  return rows[0];
}

/** Audit entry for a course change. Every course change is logged against the course. */
const auditCourse = (db, actor, action, courseId, { before = null, after = null, ctx }) =>
  audit(db, { actor, action, entityType: "course", entityId: courseId, before, after, ctx });

/**
 * Course detail for the admin editor, with signed media links and, per live
 * language, whether the draft has changed since it was published.
 */
async function courseDetail(db, courseId) {
  const draft = hydrateDraft(await loadDraft(db, courseId));
  draft.liveVersions = draft.liveVersions.map((v) => ({
    ...v,
    hasUnpublishedChanges: draft.contentUpdatedAt > v.publishedAt,
  }));
  return draft;
}

/** Rewrites positions to match `ids` order. `ids` must be exactly the current set. */
async function reorder(db, table, parentColumn, parentId, ids, label) {
  const { rows } = await db.query(`SELECT id FROM ${table} WHERE ${parentColumn} = $1`, [parentId]);
  const current = new Set(rows.map((r) => r.id));
  const given = new Set(ids);
  if (given.size !== ids.length || given.size !== current.size || ![...given].every((id) => current.has(id))) {
    throw badRequest("ORDER_MISMATCH", `Send every ${label} id of this ${parentColumn === "course_id" ? "course" : "module"} exactly once`);
  }
  await db.query(
    `UPDATE ${table} t SET position = o.position
     FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, position) WHERE t.id = o.id`,
    [ids]
  );
}

module.exports = {
  assertLanguageActive,
  assertAsset,
  lockCourse,
  touch,
  getModuleRow,
  getLessonRow,
  auditCourse,
  courseDetail,
  reorder,
};
