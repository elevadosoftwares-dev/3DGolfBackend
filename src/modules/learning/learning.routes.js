const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const f = require("../../lib/schemas");
const learning = require("./learning.service");

// Student portal courses. Mounted at /api/app/courses behind authenticate + student role.
//
// Access errors (403) the app should handle:
//   NOT_ENROLLED    the student has no enrolment for this course
//   ACCESS_REVOKED  an admin removed access
//   ACCESS_EXPIRED  access ended; details.expiresAt says when
const router = Router();

// Optional ?lang= to read another live language (defaults to the profile language).
const langQuery = z.object({ lang: z.string().trim().toLowerCase().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})?$/).optional() });
const courseParams = z.object({ courseId: f.uuid });
const lessonParams = z.object({ courseId: f.uuid, lessonId: f.uuid });

router.get(
  "/",
  validate({ query: z.object({ status: z.enum(["active", "expired"]).optional() }) }),
  async (req, res) => {
    res.json(await learning.myCourses(req.user.id, req.valid.query));
  }
);

router.get("/:courseId", validate({ params: courseParams, query: langQuery }), async (req, res) => {
  res.json(await learning.getCourse(req.user.id, req.valid.params.courseId, req.valid.query));
});

router.get("/:courseId/lessons/:lessonId", validate({ params: lessonParams, query: langQuery }), async (req, res) => {
  const { courseId, lessonId } = req.valid.params;
  res.json(await learning.getLesson(req.user.id, courseId, lessonId, req.valid.query, { sessionId: req.user.sessionId }));
});

// Fresh video/document links before the open ones expire (they last MEDIA_VIDEO_URL_TTL_MINUTES).
router.get("/:courseId/lessons/:lessonId/media", validate({ params: lessonParams, query: langQuery }), async (req, res) => {
  const { courseId, lessonId } = req.valid.params;
  res.json(await learning.getLessonMedia(req.user.id, courseId, lessonId, req.valid.query, { sessionId: req.user.sessionId }));
});

router.put(
  "/:courseId/lessons/:lessonId/progress",
  validate({
    params: lessonParams,
    query: langQuery,
    body: z
      .object({
        positionSeconds: z.number().int().min(0).max(86400).optional(),
        durationSeconds: z.number().int().min(0).max(86400).optional(),
        completed: z.literal(true).optional(),
      })
      .strict()
      .refine((b) => Object.keys(b).length > 0, "Send positionSeconds, durationSeconds or completed"),
  }),
  async (req, res) => {
    const { courseId, lessonId } = req.valid.params;
    res.json(await learning.saveProgress(req.user.id, courseId, lessonId, req.valid.body, req.valid.query));
  }
);

module.exports = router;
