// Modules and lessons of a course draft. Every function returns the updated course
// detail so the admin editor can re-render from one response.
const { withTransaction } = require("../../config/db");
const { badRequest, notFound } = require("../../lib/errors");
const {
  assertLanguageActive,
  assertAsset,
  lockCourse,
  touch,
  getModuleRow,
  getLessonRow,
  auditCourse,
  courseDetail,
  reorder,
} = require("./common");

/** Runs `fn` in a transaction with the course locked, then marks the draft changed. */
const edit = (courseId, fn) =>
  withTransaction(async (db) => {
    await lockCourse(db, courseId);
    const result = await fn(db);
    await touch(db, courseId);
    return result;
  });

const nextPosition = async (db, table, column, parentId) =>
  (await db.query(`SELECT COALESCE(MAX(position), 0) + 1 AS n FROM ${table} WHERE ${column} = $1`, [parentId])).rows[0].n;

// ---------------------------------------------------------------------------
// Modules
// ---------------------------------------------------------------------------

async function createModule(actor, courseId, { languageCode, title, description }, ctx) {
  return edit(courseId, async (db) => {
    await assertLanguageActive(db, languageCode);
    const position = await nextPosition(db, "course_modules", "course_id", courseId);
    const { rows } = await db.query("INSERT INTO course_modules (course_id, position) VALUES ($1, $2) RETURNING id", [courseId, position]);
    const moduleId = rows[0].id;
    await db.query("INSERT INTO module_translations (module_id, language_code, title, description) VALUES ($1, $2, $3, $4)", [
      moduleId, languageCode, title, description ?? null,
    ]);
    await auditCourse(db, actor, "course.module_created", courseId, { after: { moduleId, languageCode, title }, ctx });
    return { id: moduleId, course: await courseDetail(db, courseId) };
  });
}

async function saveModuleTranslation(actor, courseId, moduleId, languageCode, { title, description }, ctx) {
  return edit(courseId, async (db) => {
    await getModuleRow(db, courseId, moduleId);
    await assertLanguageActive(db, languageCode);
    const before = (
      await db.query("SELECT title, description FROM module_translations WHERE module_id = $1 AND language_code = $2", [moduleId, languageCode])
    ).rows[0];
    await db.query(
      `INSERT INTO module_translations (module_id, language_code, title, description) VALUES ($1, $2, $3, $4)
       ON CONFLICT (module_id, language_code) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description`,
      [moduleId, languageCode, title, description ?? null]
    );
    await auditCourse(db, actor, "course.module_translation_saved", courseId, {
      before: before ? { moduleId, languageCode, ...before } : null,
      after: { moduleId, languageCode, title, description: description ?? null },
      ctx,
    });
    return courseDetail(db, courseId);
  });
}

async function deleteModuleTranslation(actor, courseId, moduleId, languageCode, ctx) {
  return edit(courseId, async (db) => {
    await getModuleRow(db, courseId, moduleId);
    const { rows } = await db.query(
      "DELETE FROM module_translations WHERE module_id = $1 AND language_code = $2 RETURNING title",
      [moduleId, languageCode]
    );
    if (!rows[0]) throw notFound("This module has no text in that language");
    await auditCourse(db, actor, "course.module_translation_deleted", courseId, { before: { moduleId, languageCode, title: rows[0].title }, ctx });
    return courseDetail(db, courseId);
  });
}

/** Deletes a module and its lessons from the draft. Published versions keep their copy. */
async function deleteModule(actor, courseId, moduleId, ctx) {
  return edit(courseId, async (db) => {
    await getModuleRow(db, courseId, moduleId);
    const lessons = (await db.query("SELECT COUNT(*)::int AS n FROM lessons WHERE module_id = $1", [moduleId])).rows[0].n;
    const titles = (await db.query("SELECT language_code, title FROM module_translations WHERE module_id = $1", [moduleId])).rows;
    await db.query("DELETE FROM course_modules WHERE id = $1", [moduleId]);
    await auditCourse(db, actor, "course.module_deleted", courseId, {
      before: { moduleId, titles: Object.fromEntries(titles.map((t) => [t.language_code, t.title])), lessonCount: lessons },
      ctx,
    });
    return courseDetail(db, courseId);
  });
}

async function reorderModules(actor, courseId, moduleIds, ctx) {
  return edit(courseId, async (db) => {
    await reorder(db, "course_modules", "course_id", courseId, moduleIds, "module");
    await auditCourse(db, actor, "course.modules_reordered", courseId, { after: { moduleIds }, ctx });
    return courseDetail(db, courseId);
  });
}

// ---------------------------------------------------------------------------
// Lessons
// ---------------------------------------------------------------------------

/** Validates the media of a lesson translation: the right kind, in this language or Shared. */
async function checkLessonMedia(db, { videoId, documentId }, language) {
  await assertAsset(db, videoId, ["video"], "videoId", { language });
  await assertAsset(db, documentId, ["document"], "documentId", { language });
}

async function createLesson(actor, courseId, moduleId, input, ctx) {
  return edit(courseId, async (db) => {
    await getModuleRow(db, courseId, moduleId);
    await assertLanguageActive(db, input.languageCode);
    await checkLessonMedia(db, input, input.languageCode);
    const position = await nextPosition(db, "lessons", "module_id", moduleId);
    const { rows } = await db.query(
      "INSERT INTO lessons (module_id, type, position, estimated_minutes) VALUES ($1, $2, $3, $4) RETURNING id",
      [moduleId, input.type, position, input.estimatedMinutes ?? null]
    );
    const lessonId = rows[0].id;
    await db.query(
      `INSERT INTO lesson_translations (lesson_id, language_code, title, summary, body, video_id, document_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [lessonId, input.languageCode, input.title, input.summary ?? null, input.body ?? null, input.videoId ?? null, input.documentId ?? null]
    );
    await auditCourse(db, actor, "course.lesson_created", courseId, {
      after: { lessonId, moduleId, type: input.type, languageCode: input.languageCode, title: input.title },
      ctx,
    });
    return { id: lessonId, course: await courseDetail(db, courseId) };
  });
}

/** Changes lesson type, duration or free-preview flag, or moves it to the end of another module. */
async function updateLesson(actor, courseId, lessonId, input, ctx) {
  return edit(courseId, async (db) => {
    const before = await getLessonRow(db, courseId, lessonId);
    const after = { type: before.type, estimatedMinutes: before.estimated_minutes, moduleId: before.module_id, isPreview: before.is_preview };
    if (input.type !== undefined) after.type = input.type;
    if (input.isPreview !== undefined) after.isPreview = input.isPreview;
    if (input.estimatedMinutes !== undefined) after.estimatedMinutes = input.estimatedMinutes;
    let position = before.position;
    if (input.moduleId !== undefined && input.moduleId !== before.module_id) {
      await getModuleRow(db, courseId, input.moduleId);
      after.moduleId = input.moduleId;
      position = await nextPosition(db, "lessons", "module_id", input.moduleId);
    }
    await db.query(
      "UPDATE lessons SET type = $2, estimated_minutes = $3, module_id = $4, position = $5, is_preview = $6 WHERE id = $1",
      [lessonId, after.type, after.estimatedMinutes, after.moduleId, position, after.isPreview]
    );
    await auditCourse(db, actor, "course.lesson_updated", courseId, {
      before: { lessonId, type: before.type, estimatedMinutes: before.estimated_minutes, moduleId: before.module_id, isPreview: before.is_preview },
      after: { lessonId, ...after },
      ctx,
    });
    return courseDetail(db, courseId);
  });
}

/** Creates or replaces the lesson's text and main media in one language. */
async function saveLessonTranslation(actor, courseId, lessonId, languageCode, input, ctx) {
  return edit(courseId, async (db) => {
    await getLessonRow(db, courseId, lessonId);
    await assertLanguageActive(db, languageCode);
    await checkLessonMedia(db, input, languageCode);
    const before = (
      await db.query(
        "SELECT title, summary, body, video_id, document_id FROM lesson_translations WHERE lesson_id = $1 AND language_code = $2",
        [lessonId, languageCode]
      )
    ).rows[0];
    const after = {
      title: input.title,
      summary: input.summary ?? null,
      body: input.body ?? null,
      video_id: input.videoId ?? null,
      document_id: input.documentId ?? null,
    };
    await db.query(
      `INSERT INTO lesson_translations (lesson_id, language_code, title, summary, body, video_id, document_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (lesson_id, language_code) DO UPDATE SET title = EXCLUDED.title, summary = EXCLUDED.summary,
         body = EXCLUDED.body, video_id = EXCLUDED.video_id, document_id = EXCLUDED.document_id`,
      [lessonId, languageCode, after.title, after.summary, after.body, after.video_id, after.document_id]
    );
    const view = (t) => t && { title: t.title, summary: t.summary, body: t.body, videoId: t.video_id, documentId: t.document_id };
    await auditCourse(db, actor, "course.lesson_translation_saved", courseId, {
      before: before ? { lessonId, languageCode, ...view(before) } : null,
      after: { lessonId, languageCode, ...view(after) },
      ctx,
    });
    return courseDetail(db, courseId);
  });
}

async function deleteLessonTranslation(actor, courseId, lessonId, languageCode, ctx) {
  return edit(courseId, async (db) => {
    await getLessonRow(db, courseId, lessonId);
    const { rows } = await db.query(
      "DELETE FROM lesson_translations WHERE lesson_id = $1 AND language_code = $2 RETURNING title",
      [lessonId, languageCode]
    );
    if (!rows[0]) throw notFound("This lesson has no content in that language");
    await auditCourse(db, actor, "course.lesson_translation_deleted", courseId, { before: { lessonId, languageCode, title: rows[0].title }, ctx });
    return courseDetail(db, courseId);
  });
}

async function deleteLesson(actor, courseId, lessonId, ctx) {
  return edit(courseId, async (db) => {
    const lesson = await getLessonRow(db, courseId, lessonId);
    const titles = (await db.query("SELECT language_code, title FROM lesson_translations WHERE lesson_id = $1", [lessonId])).rows;
    await db.query("DELETE FROM lessons WHERE id = $1", [lessonId]);
    await auditCourse(db, actor, "course.lesson_deleted", courseId, {
      before: { lessonId, moduleId: lesson.module_id, type: lesson.type, titles: Object.fromEntries(titles.map((t) => [t.language_code, t.title])) },
      ctx,
    });
    return courseDetail(db, courseId);
  });
}

async function reorderLessons(actor, courseId, moduleId, lessonIds, ctx) {
  return edit(courseId, async (db) => {
    await getModuleRow(db, courseId, moduleId);
    await reorder(db, "lessons", "module_id", moduleId, lessonIds, "lesson");
    await auditCourse(db, actor, "course.lessons_reordered", courseId, { after: { moduleId, lessonIds }, ctx });
    return courseDetail(db, courseId);
  });
}

async function assertLessonTranslation(db, lessonId, languageCode) {
  const { rows } = await db.query("SELECT 1 FROM lesson_translations WHERE lesson_id = $1 AND language_code = $2", [lessonId, languageCode]);
  if (!rows[0]) throw notFound("Add the lesson's text in this language first");
}

/** Replaces the lesson's extra files in one language. Array order is display order. */
async function setLessonResources(actor, courseId, lessonId, languageCode, resources, ctx) {
  return edit(courseId, async (db) => {
    await getLessonRow(db, courseId, lessonId);
    await assertLessonTranslation(db, lessonId, languageCode);
    for (const [i, r] of resources.entries()) {
      await assertAsset(db, r.assetId, ["document", "image", "video"], `resources.${i}.assetId`, { language: languageCode });
    }
    const before = (
      await db.query(
        "SELECT asset_id, title, downloadable FROM lesson_resources WHERE lesson_id = $1 AND language_code = $2 ORDER BY position",
        [lessonId, languageCode]
      )
    ).rows;
    await db.query("DELETE FROM lesson_resources WHERE lesson_id = $1 AND language_code = $2", [lessonId, languageCode]);
    for (const [i, r] of resources.entries()) {
      await db.query(
        `INSERT INTO lesson_resources (lesson_id, language_code, asset_id, title, downloadable, position)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [lessonId, languageCode, r.assetId, r.title, r.downloadable, i + 1]
      );
    }
    await auditCourse(db, actor, "course.lesson_resources_saved", courseId, {
      before: { lessonId, languageCode, resources: before.map((r) => ({ assetId: r.asset_id, title: r.title, downloadable: r.downloadable })) },
      after: { lessonId, languageCode, resources },
      ctx,
    });
    return courseDetail(db, courseId);
  });
}

/** Replaces the caption tracks of the lesson's video in one language. */
async function setLessonCaptions(actor, courseId, lessonId, languageCode, captions, ctx) {
  if (new Set(captions.map((c) => c.languageCode)).size !== captions.length) {
    throw badRequest("DUPLICATE_CAPTION_LANGUAGE", "Each caption language can only be added once");
  }
  return edit(courseId, async (db) => {
    const lesson = await getLessonRow(db, courseId, lessonId);
    if (lesson.type !== "video") throw badRequest("NOT_A_VIDEO_LESSON", "Captions can only be added to video lessons");
    await assertLessonTranslation(db, lessonId, languageCode);
    for (const [i, c] of captions.entries()) {
      await assertLanguageActive(db, c.languageCode, `captions.${i}.languageCode`);
      await assertAsset(db, c.assetId, ["caption"], `captions.${i}.assetId`, { language: c.languageCode });
    }
    const before = (
      await db.query(
        "SELECT caption_language_code, asset_id FROM lesson_captions WHERE lesson_id = $1 AND language_code = $2 ORDER BY caption_language_code",
        [lessonId, languageCode]
      )
    ).rows;
    await db.query("DELETE FROM lesson_captions WHERE lesson_id = $1 AND language_code = $2", [lessonId, languageCode]);
    for (const c of captions) {
      await db.query(
        "INSERT INTO lesson_captions (lesson_id, language_code, caption_language_code, asset_id) VALUES ($1, $2, $3, $4)",
        [lessonId, languageCode, c.languageCode, c.assetId]
      );
    }
    await auditCourse(db, actor, "course.lesson_captions_saved", courseId, {
      before: { lessonId, languageCode, captions: before.map((c) => ({ languageCode: c.caption_language_code, assetId: c.asset_id })) },
      after: { lessonId, languageCode, captions },
      ctx,
    });
    return courseDetail(db, courseId);
  });
}

module.exports = {
  createModule,
  saveModuleTranslation,
  deleteModuleTranslation,
  deleteModule,
  reorderModules,
  createLesson,
  updateLesson,
  saveLessonTranslation,
  deleteLessonTranslation,
  deleteLesson,
  reorderLessons,
  setLessonResources,
  setLessonCaptions,
};
