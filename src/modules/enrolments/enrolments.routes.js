const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const { sendCsv, datedFilename } = require("../../lib/csv");
const f = require("../../lib/schemas");
const enrolments = require("./enrolments.service");
const { paymentFields } = require("../payments/payments.routes");
const { getRolePermissions } = require("../../middleware/authorize");
const { forbidden } = require("../../lib/errors");
const { scopeParam, COURSE_OF, assertCourseFieldInScope } = require("../../lib/scope");

// Admin enrolment management. Mounted at /api/admin/enrolments behind authenticate.
const router = Router();
const idParam = z.object({ id: f.uuid });

// Staff limited to assigned courses only reach those courses' enrolments.
router.param("id", scopeParam(COURSE_OF.enrolment, "Enrolment not found"));

// ISO 8601 with a time zone, e.g. 2027-01-31T23:59:59Z. null = never expires.
const expiresAt = z.iso.datetime({ offset: true }).transform((s) => new Date(s)).nullable();

const filters = z.object({
  q: z.string().trim().max(100).optional(),
  courseId: f.uuid.optional(),
  userId: f.uuid.optional(),
  status: z.enum(["active", "expired", "revoked", "completed", "in_progress"]).optional(),
  payment: z.enum(["paid", "unpaid", "free"]).optional(),
  sort: z.enum(["newest", "oldest", "expiresSoon", "lastActive", "student"]).default("newest"),
});

router.get(
  "/",
  requirePermission("enrolments.read"),
  validate({ query: paginationSchema.extend(filters.shape) }),
  async (req, res) => {
    res.json(await enrolments.listEnrolments({ ...req.valid.query, courseIds: req.courseIds }));
  }
);

router.get("/export", requirePermission("enrolments.read"), validate({ query: filters }), async (req, res) => {
  const csv = await enrolments.exportEnrolments(req.user, { ...req.valid.query, courseIds: req.courseIds }, requestContext(req));
  sendCsv(res, datedFilename("enrolments"), csv);
});

router.get("/:id", requirePermission("enrolments.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await enrolments.getEnrolment(req.valid.params.id));
});

router.post(
  "/",
  requirePermission("enrolments.manage"),
  validate({
    body: z.object({
      userId: f.uuid,
      courseId: f.uuid,
      // Leave out to use the course's access duration.
      expiresAt: expiresAt.optional(),
      note: z.string().trim().max(500).optional(),
      // A payment received for this access (bank transfer, cash…). Needs payments.manage.
      payment: z.object(paymentFields).optional(),
    }),
  }),
  async (req, res) => {
    if (req.valid.body.payment && req.user.role !== "admin" && !(await getRolePermissions(req.user.role)).has("payments.manage")) {
      throw forbidden("FORBIDDEN", "You do not have permission to record payments");
    }
    assertCourseFieldInScope(req, req.valid.body.courseId);
    const { enrolment, reactivated } = await enrolments.enrol(req.user, req.valid.body, requestContext(req));
    res.status(reactivated ? 200 : 201).json({ ...enrolment, reactivated });
  }
);

router.post(
  "/:id/extend",
  requirePermission("enrolments.manage"),
  validate({
    params: idParam,
    body: z.union([
      z.object({ expiresAt }).strict(),
      z.object({ days: z.number().int().min(1).max(3650) }).strict(),
    ]),
  }),
  async (req, res) => {
    res.json(await enrolments.extend(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

router.post(
  "/:id/revoke",
  requirePermission("enrolments.manage"),
  validate({ params: idParam, body: z.object({ reason: z.string().trim().max(500).optional() }) }),
  async (req, res) => {
    res.json(await enrolments.revoke(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

router.post(
  "/:id/restore",
  requirePermission("enrolments.manage"),
  validate({ params: idParam, body: z.object({ expiresAt: expiresAt.optional() }) }),
  async (req, res) => {
    res.json(await enrolments.restore(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

module.exports = router;
