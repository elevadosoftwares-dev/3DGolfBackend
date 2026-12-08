const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const courses = require("./courses.service");
const structure = require("./structure.service");
const staff = require("./staff.service");
const { scopeParam } = require("../../lib/scope");

// Courses, modules, lessons, translations, prices and publishing.
// Mounted at /api/admin/courses. Staff limited to assigned courses (see lib/scope) only
// reach their own courses; any other course is a 404.
const router = Router();

router.param("id", scopeParam("SELECT id AS course_id FROM courses WHERE id = $1", "Course not found"));

const read = requirePermission("courses.read");
const manage = requirePermission("courses.manage");
const publish = requirePermission("courses.publish");

// ---- Field schemas ---------------------------------------------------------
const lang = z.string().trim().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, "Invalid language code");
const slug = z
  .string()
  .trim()
  .toLowerCase()
  .max(120)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, numbers and single hyphens, e.g. level-1-coaching");
const title = z.string().trim().min(1, "Required").max(200);
const summary = z.string().trim().max(500).nullish();
const markdown = z.string().max(100_000).nullish();
const accessDurationDays = z.number().int().min(1).max(3650).nullable();
const lessonType = z.enum(["video", "document", "text"]);
const estimatedMinutes = z.number().int().min(1).max(1440).nullable();

const p = {
  id: z.object({ id: f.uuid }),
  lang: z.object({ id: f.uuid, lang }),
  module: z.object({ id: f.uuid, moduleId: f.uuid }),
  moduleLang: z.object({ id: f.uuid, moduleId: f.uuid, lang }),
  lesson: z.object({ id: f.uuid, lessonId: f.uuid }),
  lessonLang: z.object({ id: f.uuid, lessonId: f.uuid, lang }),
};
const ctx = requestContext;

// ---- Courses ---------------------------------------------------------------
router.get(
  "/",
  read,
  validate({
    query: paginationSchema.extend({
      q: z.string().trim().max(100).optional(),
      status: z.enum(["draft", "published", "archived"]).optional(),
      language: lang.optional(),
      sort: z.enum(["updated", "newest", "title"]).default("updated"),
    }),
  }),
  async (req, res) => res.json(await courses.listCourses({ ...req.valid.query, courseIds: req.courseIds }))
);

router.post(
  "/",
  manage,
  validate({
    body: z.object({
      slug,
      title,
      summary,
      description: markdown,
      fallbackLanguageCode: lang.optional(),
      accessDurationDays: accessDurationDays.optional(),
    }),
  }),
  async (req, res) => {
    const course = await courses.createCourse(req.user, req.valid.body, ctx(req));
    if (req.courseIds) await staff.assignCreator(course.id, req.user.id);
    res.status(201).json(course);
  }
);

router.get("/:id", read, validate({ params: p.id }), async (req, res) => res.json(await courses.getCourse(req.valid.params.id)));

router.patch(
  "/:id",
  manage,
  validate({
    params: p.id,
    body: z
      .object({ slug, fallbackLanguageCode: lang, accessDurationDays, coverImageId: f.uuid.nullable() })
      .partial()
      .strict(),
  }),
  async (req, res) => res.json(await courses.updateCourse(req.user, req.valid.params.id, req.valid.body, ctx(req)))
);

router.delete("/:id", manage, validate({ params: p.id }), async (req, res) => {
  await courses.deleteCourse(req.user, req.valid.params.id, ctx(req));
  res.status(204).end();
});

router.put(
  "/:id/translations/:lang",
  manage,
  validate({ params: p.lang, body: z.object({ title, summary, description: markdown }).strict() }),
  async (req, res) =>
    res.json(await courses.saveCourseTranslation(req.user, req.valid.params.id, req.valid.params.lang, req.valid.body, ctx(req)))
);

// Removes the language from the whole course draft (course, module and lesson text).
router.delete("/:id/translations/:lang", manage, validate({ params: p.lang }), async (req, res) =>
  res.json(await courses.removeCourseLanguage(req.user, req.valid.params.id, req.valid.params.lang, ctx(req)))
);

router.put(
  "/:id/prices",
  manage,
  validate({
    params: p.id,
    body: z.object({
      prices: z
        .array(
          z.object({
            currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code"),
            amountMinor: z.number().int().min(0).max(100_000_000),
          })
        )
        .max(20),
    }),
  }),
  async (req, res) => res.json(await courses.setPrices(req.user, req.valid.params.id, req.valid.body.prices, ctx(req)))
);

router.post("/:id/duplicate", manage, validate({ params: p.id, body: z.object({ slug }) }), async (req, res) => {
  const copy = await courses.duplicateCourse(req.user, req.valid.params.id, req.valid.body, ctx(req));
  if (req.courseIds) await staff.assignCreator(copy.id, req.user.id);
  res.status(201).json(copy);
});

// ---- Staff (instructors) assigned to the course -----------------------------
router.get("/:id/staff", read, validate({ params: p.id }), async (req, res) =>
  res.json(await staff.listCourseStaff(req.valid.params.id))
);

router.put(
  "/:id/staff",
  requirePermission("users.manage"),
  validate({ params: p.id, body: z.object({ userIds: z.array(f.uuid).max(100) }) }),
  async (req, res) => res.json(await staff.setCourseStaff(req.user, req.valid.params.id, req.valid.body.userIds, ctx(req)))
);

router.post("/:id/archive", publish, validate({ params: p.id }), async (req, res) =>
  res.json(await courses.archiveCourse(req.user, req.valid.params.id, ctx(req)))
);

router.post("/:id/restore", publish, validate({ params: p.id }), async (req, res) =>
  res.json(await courses.restoreCourse(req.user, req.valid.params.id, ctx(req)))
);

// ---- Preview, publishing, versions -----------------------------------------
router.get("/:id/preview", read, validate({ params: p.id, query: z.object({ language: lang }) }), async (req, res) =>
  res.json(await courses.previewCourse(req.valid.params.id, req.valid.query.language))
);

router.post(
  "/:id/publish",
  publish,
  validate({
    params: p.id,
    body: z.object({ languages: z.array(lang).min(1).max(50), changeNote: z.string().trim().max(500).optional() }),
  }),
  async (req, res) => res.json(await courses.publishCourse(req.user, req.valid.params.id, req.valid.body, ctx(req)))
);

router.post(
  "/:id/unpublish",
  publish,
  validate({ params: p.id, body: z.object({ languages: z.array(lang).min(1).max(50) }) }),
  async (req, res) => res.json(await courses.unpublishCourse(req.user, req.valid.params.id, req.valid.body, ctx(req)))
);

router.get("/:id/versions", read, validate({ params: p.id, query: z.object({ language: lang.optional() }) }), async (req, res) =>
  res.json(await courses.listVersions(req.valid.params.id, req.valid.query.language))
);

router.get(
  "/:id/versions/:versionId",
  read,
  validate({ params: z.object({ id: f.uuid, versionId: f.uuid }) }),
  async (req, res) => res.json(await courses.getVersion(req.valid.params.id, req.valid.params.versionId))
);

// What a student with this language preference sees (live version, with fallback).
router.get("/:id/live", read, validate({ params: p.id, query: z.object({ language: lang.optional() }) }), async (req, res) => {
  const live = await courses.resolveLiveCourse(req.valid.params.id, req.valid.query.language);
  if (!live) return res.status(404).json({ error: { code: "NOT_PUBLISHED", message: "This course has no published version" } });
  res.json(live);
});

// ---- Modules ---------------------------------------------------------------
router.post(
  "/:id/modules",
  manage,
  validate({ params: p.id, body: z.object({ languageCode: lang, title, description: markdown }) }),
  async (req, res) => res.status(201).json(await structure.createModule(req.user, req.valid.params.id, req.valid.body, ctx(req)))
);

router.put(
  "/:id/modules/order",
  manage,
  validate({ params: p.id, body: z.object({ moduleIds: z.array(f.uuid).max(500) }) }),
  async (req, res) => res.json(await structure.reorderModules(req.user, req.valid.params.id, req.valid.body.moduleIds, ctx(req)))
);

router.put(
  "/:id/modules/:moduleId/translations/:lang",
  manage,
  validate({ params: p.moduleLang, body: z.object({ title, description: markdown }).strict() }),
  async (req, res) => {
    const { id, moduleId, lang: code } = req.valid.params;
    res.json(await structure.saveModuleTranslation(req.user, id, moduleId, code, req.valid.body, ctx(req)));
  }
);

router.delete("/:id/modules/:moduleId/translations/:lang", manage, validate({ params: p.moduleLang }), async (req, res) => {
  const { id, moduleId, lang: code } = req.valid.params;
  res.json(await structure.deleteModuleTranslation(req.user, id, moduleId, code, ctx(req)));
});

router.delete("/:id/modules/:moduleId", manage, validate({ params: p.module }), async (req, res) =>
  res.json(await structure.deleteModule(req.user, req.valid.params.id, req.valid.params.moduleId, ctx(req)))
);

router.put(
  "/:id/modules/:moduleId/lessons/order",
  manage,
  validate({ params: p.module, body: z.object({ lessonIds: z.array(f.uuid).max(500) }) }),
  async (req, res) => {
    const { id, moduleId } = req.valid.params;
    res.json(await structure.reorderLessons(req.user, id, moduleId, req.valid.body.lessonIds, ctx(req)));
  }
);

// ---- Lessons ---------------------------------------------------------------
const lessonContent = {
  title,
  summary,
  body: markdown,
  videoId: f.uuid.nullish(),
  documentId: f.uuid.nullish(),
};

router.post(
  "/:id/modules/:moduleId/lessons",
  manage,
  validate({
    params: p.module,
    body: z.object({ type: lessonType, estimatedMinutes: estimatedMinutes.optional(), languageCode: lang, ...lessonContent }),
  }),
  async (req, res) => {
    const { id, moduleId } = req.valid.params;
    res.status(201).json(await structure.createLesson(req.user, id, moduleId, req.valid.body, ctx(req)));
  }
);

router.patch(
  "/:id/lessons/:lessonId",
  manage,
  validate({
    params: p.lesson,
    body: z.object({ type: lessonType, estimatedMinutes, moduleId: f.uuid, isPreview: z.boolean() }).partial().strict(),
  }),
  async (req, res) => {
    const { id, lessonId } = req.valid.params;
    res.json(await structure.updateLesson(req.user, id, lessonId, req.valid.body, ctx(req)));
  }
);

router.delete("/:id/lessons/:lessonId", manage, validate({ params: p.lesson }), async (req, res) =>
  res.json(await structure.deleteLesson(req.user, req.valid.params.id, req.valid.params.lessonId, ctx(req)))
);

router.put(
  "/:id/lessons/:lessonId/translations/:lang",
  manage,
  validate({ params: p.lessonLang, body: z.object(lessonContent).strict() }),
  async (req, res) => {
    const { id, lessonId, lang: code } = req.valid.params;
    res.json(await structure.saveLessonTranslation(req.user, id, lessonId, code, req.valid.body, ctx(req)));
  }
);

router.delete("/:id/lessons/:lessonId/translations/:lang", manage, validate({ params: p.lessonLang }), async (req, res) => {
  const { id, lessonId, lang: code } = req.valid.params;
  res.json(await structure.deleteLessonTranslation(req.user, id, lessonId, code, ctx(req)));
});

router.put(
  "/:id/lessons/:lessonId/translations/:lang/resources",
  manage,
  validate({
    params: p.lessonLang,
    body: z.object({
      resources: z
        .array(z.object({ assetId: f.uuid, title, downloadable: z.boolean().default(true) }))
        .max(50),
    }),
  }),
  async (req, res) => {
    const { id, lessonId, lang: code } = req.valid.params;
    res.json(await structure.setLessonResources(req.user, id, lessonId, code, req.valid.body.resources, ctx(req)));
  }
);

router.put(
  "/:id/lessons/:lessonId/translations/:lang/captions",
  manage,
  validate({
    params: p.lessonLang,
    body: z.object({ captions: z.array(z.object({ languageCode: lang, assetId: f.uuid })).max(50) }),
  }),
  async (req, res) => {
    const { id, lessonId, lang: code } = req.valid.params;
    res.json(await structure.setLessonCaptions(req.user, id, lessonId, code, req.valid.body.captions, ctx(req)));
  }
);

module.exports = router;
