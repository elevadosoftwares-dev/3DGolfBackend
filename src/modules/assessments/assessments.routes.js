const { evidenceFile, requireFile } = require("../../middleware/upload");
const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const banks = require("./banks.service");
const assessments = require("./assessments.service");
const attempts = require("./attempts.service");
const student = require("./student.service");
const { query } = require("../../config/db");
const { notFound } = require("../../lib/errors");
const { scopeParam, COURSE_OF, assertCourseFieldInScope } = require("../../lib/scope");

const idParam = z.object({ id: f.uuid });
const q = z.string().trim().max(100).optional();
const nonEmpty = (schema) => schema.refine((b) => Object.keys(b).length > 0, "Send at least one field");
const markdown = (max) => z.string().trim().max(max);

// ---------------------------------------------------------------------------
// /api/admin/question-banks
// ---------------------------------------------------------------------------
const bankRoutes = Router();
// Staff limited to assigned courses see banks of their courses and banks their courses'
// assessments use.
const BANK_IN_SCOPE = (p) => `(b.course_id = ANY(${p}::uuid[]) OR EXISTS (
  SELECT 1 FROM assessment_questions aq JOIN questions qn ON qn.id = aq.question_id
  JOIN assessments a ON a.id = aq.assessment_id WHERE qn.bank_id = b.id AND a.course_id = ANY(${p}::uuid[])))`;
bankRoutes.param("id", async (req, res, next, id) => {
  if (!req.courseIds) return next();
  try {
    const { rows } = await query(`SELECT ${BANK_IN_SCOPE("$2")} AS ok FROM question_banks b WHERE b.id = $1`, [id, req.courseIds]);
    if (rows[0] && !rows[0].ok) throw notFound("Question bank not found");
  } catch (err) {
    if (err.code !== "22P02") throw err;
  }
  next();
});
const bankBody = z.object({
  title: z.string().trim().min(1, "Required").max(200),
  description: z.string().trim().max(1000).nullable().optional(),
  courseId: f.uuid.nullable().optional(),
});
const option = z.object({ label: z.string().trim().min(1, "Required").max(1000), isCorrect: z.boolean() });
const questionFields = {
  type: z.enum(["single", "multiple", "true_false", "text", "upload"]),
  prompt: markdown(10000).min(1, "Required"),
  explanation: markdown(10000).nullable().optional(),
  points: z.number().int().min(1).max(100).optional(),
  options: z.array(option).max(20).optional(),
  correctAnswer: z.boolean().optional(), // true_false only
};
const questionParams = z.object({ id: f.uuid, questionId: f.uuid });

bankRoutes.get(
  "/",
  requirePermission("assessments.read"),
  validate({ query: paginationSchema.extend({ q, courseId: f.uuid.optional() }) }),
  async (req, res) => res.json(await banks.listBanks({ ...req.valid.query, scope: req.courseIds && { sql: BANK_IN_SCOPE, courseIds: req.courseIds } }))
);
bankRoutes.post("/", requirePermission("assessments.manage"), validate({ body: bankBody }), async (req, res) => {
  assertCourseFieldInScope(req, req.valid.body.courseId);
  res.status(201).json(await banks.createBank(req.user, req.valid.body, requestContext(req)));
});
bankRoutes.get("/:id", requirePermission("assessments.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await banks.getBank(req.valid.params.id));
});
bankRoutes.patch(
  "/:id",
  requirePermission("assessments.manage"),
  validate({ params: idParam, body: nonEmpty(bankBody.partial().strict()) }),
  async (req, res) => res.json(await banks.updateBank(req.user, req.valid.params.id, req.valid.body, requestContext(req)))
);
bankRoutes.delete("/:id", requirePermission("assessments.manage"), validate({ params: idParam }), async (req, res) => {
  await banks.deleteBank(req.user, req.valid.params.id, requestContext(req));
  res.status(204).end();
});
bankRoutes.post(
  "/:id/questions",
  requirePermission("assessments.manage"),
  validate({ params: idParam, body: z.object(questionFields).strict() }),
  async (req, res) => {
    res.status(201).json(await banks.createQuestion(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);
bankRoutes.put(
  "/:id/questions/order",
  requirePermission("assessments.manage"),
  validate({ params: idParam, body: z.object({ questionIds: z.array(f.uuid).max(1000) }) }),
  async (req, res) => {
    res.json(await banks.reorderQuestions(req.user, req.valid.params.id, req.valid.body.questionIds, requestContext(req)));
  }
);
bankRoutes.patch(
  "/:id/questions/:questionId",
  requirePermission("assessments.manage"),
  validate({ params: questionParams, body: nonEmpty(z.object(questionFields).partial().strict()) }),
  async (req, res) => {
    const { id, questionId } = req.valid.params;
    res.json(await banks.updateQuestion(req.user, id, questionId, req.valid.body, requestContext(req)));
  }
);
bankRoutes.put(
  "/:id/questions/:questionId/translations/:lang",
  requirePermission("assessments.manage"),
  validate({
    params: questionParams.extend({ lang: f.languageCode }),
    body: z.object({
      prompt: markdown(10000),
      explanation: markdown(10000).nullable().optional(),
      options: z.array(z.string().trim().max(1000)).max(20).optional(),
    }).strict(),
  }),
  async (req, res) => {
    const { id, questionId, lang } = req.valid.params;
    res.json(await banks.saveQuestionTranslation(req.user, id, questionId, lang, req.valid.body, requestContext(req)));
  }
);
bankRoutes.delete("/:id/questions/:questionId", requirePermission("assessments.manage"), validate({ params: questionParams }), async (req, res) => {
  const { id, questionId } = req.valid.params;
  await banks.deleteQuestion(req.user, id, questionId, requestContext(req));
  res.status(204).end();
});

// ---------------------------------------------------------------------------
// /api/admin/assessments
// ---------------------------------------------------------------------------
const assessmentRoutes = Router();
assessmentRoutes.param("id", scopeParam(COURSE_OF.assessment, "Assessment not found"));
const currencyCode = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code");
const settings = {
  title: z.string().trim().min(1, "Required").max(200),
  instructions: markdown(20000).nullable(),
  moduleId: f.uuid.nullable(),
  isRequired: z.boolean(),
  unlockRule: z.enum(["always", "after_lessons"]),
  passingScore: z.number().int().min(0).max(100),
  timeLimitMinutes: z.number().int().min(1).max(600).nullable(),
  maxAttempts: z.number().int().min(1).max(100).nullable(),
  questionsPerAttempt: z.number().int().min(1).max(1000).nullable(),
  shuffleQuestions: z.boolean(),
  shuffleOptions: z.boolean(),
  resultVisibility: z.enum(["score", "feedback", "answers", "none"]),
  retakeWaitHours: z.number().int().min(1).max(8760).nullable(),
  retakeWindowDays: z.number().int().min(1).max(3650).nullable(),
  // Amount in minor units (pence/cents). Payment arrives in Phase 5; until then a fee
  // blocks paid retakes unless an admin waives it with a retake override.
  retakeFee: z.object({ amountMinor: z.number().int().min(1).max(100_000_000), currency: currencyCode }).nullable(),
};
const optionalSettings = z.object(settings).partial();

assessmentRoutes.get(
  "/",
  requirePermission("assessments.read"),
  validate({
    query: paginationSchema.extend({ q, courseId: f.uuid.optional(), status: z.enum(["draft", "published", "archived"]).optional() }),
  }),
  async (req, res) => res.json(await assessments.listAssessments({ ...req.valid.query, courseIds: req.courseIds }))
);
assessmentRoutes.post(
  "/",
  requirePermission("assessments.manage"),
  validate({ body: optionalSettings.extend({ courseId: f.uuid, title: settings.title }).strict() }),
  async (req, res) => {
    assertCourseFieldInScope(req, req.valid.body.courseId);
    res.status(201).json(await assessments.createAssessment(req.user, req.valid.body, requestContext(req)));
  }
);
assessmentRoutes.get("/:id", requirePermission("assessments.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await assessments.getAssessment(req.valid.params.id));
});
assessmentRoutes.patch(
  "/:id",
  requirePermission("assessments.manage"),
  validate({ params: idParam, body: nonEmpty(optionalSettings.strict()) }),
  async (req, res) => res.json(await assessments.updateAssessment(req.user, req.valid.params.id, req.valid.body, requestContext(req)))
);
assessmentRoutes.delete("/:id", requirePermission("assessments.manage"), validate({ params: idParam }), async (req, res) => {
  await assessments.deleteAssessment(req.user, req.valid.params.id, requestContext(req));
  res.status(204).end();
});
assessmentRoutes.put(
  "/:id/translations/:lang",
  requirePermission("assessments.manage"),
  validate({
    params: idParam.extend({ lang: f.languageCode }),
    body: z.object({ title: z.string().trim().max(200), instructions: markdown(20000).nullable().optional() }).strict(),
  }),
  async (req, res) => {
    const { id, lang } = req.valid.params;
    res.json(await assessments.saveTranslation(req.user, id, lang, req.valid.body, requestContext(req)));
  }
);
assessmentRoutes.put(
  "/:id/questions",
  requirePermission("assessments.manage"),
  validate({ params: idParam, body: z.object({ questionIds: z.array(f.uuid).max(500) }) }),
  async (req, res) => {
    res.json(await assessments.setQuestions(req.user, req.valid.params.id, req.valid.body.questionIds, requestContext(req)));
  }
);
for (const action of ["publish", "unpublish", "archive"]) {
  assessmentRoutes.post(`/:id/${action}`, requirePermission("assessments.manage"), validate({ params: idParam }), async (req, res) => {
    res.json(await assessments[action](req.user, req.valid.params.id, requestContext(req)));
  });
}
assessmentRoutes.post("/:id/release-results", requirePermission("assessments.grade"), validate({ params: idParam }), async (req, res) => {
  res.json(await assessments.releaseResults(req.user, req.valid.params.id, requestContext(req)));
});
assessmentRoutes.get(
  "/:id/eligibility",
  requirePermission("assessments.read"),
  validate({ params: idParam, query: z.object({ userId: f.uuid }) }),
  async (req, res) => res.json(await assessments.studentEligibility(req.valid.params.id, req.valid.query.userId))
);
assessmentRoutes.get(
  "/:id/retake-grants",
  requirePermission("assessments.read"),
  validate({ params: idParam, query: z.object({ userId: f.uuid.optional() }) }),
  async (req, res) => res.json(await assessments.listGrants(req.valid.params.id, req.valid.query))
);
assessmentRoutes.post(
  "/:id/retake-grants",
  requirePermission("retakes.override"),
  validate({
    params: idParam,
    body: z.object({
      userId: f.uuid,
      waiveWait: z.boolean().default(false),
      waiveFee: z.boolean().default(false),
      expiresAt: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).nullable().optional(),
      reason: z.string().trim().min(1, "Give a reason").max(500),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await assessments.grantRetake(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);
assessmentRoutes.post(
  "/:id/retake-grants/:grantId/revoke",
  requirePermission("retakes.override"),
  validate({ params: z.object({ id: f.uuid, grantId: f.uuid }) }),
  async (req, res) => {
    const { id, grantId } = req.valid.params;
    res.json(await assessments.revokeGrant(req.user, id, grantId, requestContext(req)));
  }
);

// ---------------------------------------------------------------------------
// /api/admin/attempts
// ---------------------------------------------------------------------------
const attemptRoutes = Router();
attemptRoutes.param("id", scopeParam(COURSE_OF.attempt, "Attempt not found"));
attemptRoutes.get(
  "/",
  requirePermission("assessments.read"),
  validate({
    query: paginationSchema.extend({
      q,
      assessmentId: f.uuid.optional(),
      userId: f.uuid.optional(),
      courseId: f.uuid.optional(),
      status: z.enum(["in_progress", "pending_review", "graded", "passed", "failed"]).optional(),
      sort: z.enum(["newest", "oldest"]).default("newest"),
    }),
  }),
  async (req, res) => res.json(await attempts.listAttempts({ ...req.valid.query, courseIds: req.courseIds }))
);
attemptRoutes.get("/:id", requirePermission("assessments.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await attempts.getAttempt(req.valid.params.id));
});
attemptRoutes.post(
  "/:id/grade",
  requirePermission("assessments.grade"),
  validate({
    params: idParam,
    body: z.object({
      answers: z
        .array(z.object({ questionId: f.uuid, points: z.number().int().min(0).max(100), comment: z.string().trim().max(2000).nullable().optional() }))
        .max(1000),
    }),
  }),
  async (req, res) => res.json(await attempts.grade(req.user, req.valid.params.id, req.valid.body.answers, requestContext(req)))
);
attemptRoutes.post("/:id/release", requirePermission("assessments.grade"), validate({ params: idParam }), async (req, res) => {
  res.json(await attempts.release(req.user, req.valid.params.id, requestContext(req)));
});

// ---------------------------------------------------------------------------
// Student: /api/app/courses/:courseId/assessments and /api/app/attempts
// ---------------------------------------------------------------------------
const studentCourseRoutes = Router({ mergeParams: true });
const courseParams = z.object({ courseId: f.uuid });
const assessmentParams = z.object({ courseId: f.uuid, assessmentId: f.uuid });

studentCourseRoutes.get("/", validate({ params: courseParams }), async (req, res) => {
  res.json(await student.listForCourse(req.user.id, req.valid.params.courseId));
});
studentCourseRoutes.get("/:assessmentId", validate({ params: assessmentParams }), async (req, res) => {
  const { courseId, assessmentId } = req.valid.params;
  res.json(await student.getForStudent(req.user.id, courseId, assessmentId));
});
studentCourseRoutes.post("/:assessmentId/attempts", validate({ params: assessmentParams }), async (req, res) => {
  const { courseId, assessmentId } = req.valid.params;
  const { resumed, attempt } = await student.startAttempt(req.user.id, courseId, assessmentId);
  res.status(resumed ? 200 : 201).json({ ...attempt, resumed });
});

const studentAttemptRoutes = Router();
studentAttemptRoutes.get("/:id", validate({ params: idParam }), async (req, res) => {
  res.json(await student.getAttempt(req.user.id, req.valid.params.id));
});
studentAttemptRoutes.put(
  "/:id/answers/:questionId",
  validate({
    params: questionParams,
    body: z
      .object({ optionIds: z.array(f.uuid).max(20).optional(), text: z.string().max(20000).optional() })
      .strict()
      .refine((b) => b.optionIds !== undefined || b.text !== undefined, "Send optionIds or text"),
  }),
  async (req, res) => {
    const { id, questionId } = req.valid.params;
    res.json(await student.saveAnswer(req.user.id, id, questionId, req.valid.body));
  }
);
// Evidence questions: one photo or video per request (multipart, field "file").
studentAttemptRoutes.post(
  "/:id/answers/:questionId/files",
  validate({ params: questionParams }),
  evidenceFile,
  requireFile,
  async (req, res) => {
    const { id, questionId } = req.valid.params;
    res.status(201).json(await student.addEvidence(req.user.id, id, questionId, req.file));
  }
);
studentAttemptRoutes.delete(
  "/:id/answers/:questionId/files/:fileId",
  validate({ params: questionParams.extend({ fileId: f.uuid }) }),
  async (req, res) => {
    const { id, questionId, fileId } = req.valid.params;
    res.json(await student.removeEvidence(req.user.id, id, questionId, fileId));
  }
);
studentAttemptRoutes.post("/:id/submit", validate({ params: idParam }), async (req, res) => {
  res.json(await student.submitAttempt(req.user.id, req.valid.params.id));
});

module.exports = { bankRoutes, assessmentRoutes, attemptRoutes, studentCourseRoutes, studentAttemptRoutes };
