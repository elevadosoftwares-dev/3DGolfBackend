const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const { sendCsv, datedFilename } = require("../../lib/csv");
const f = require("../../lib/schemas");
const payments = require("./payments.service");
const { scopeParam, COURSE_OF, assertRecordInScope } = require("../../lib/scope");

// Manual payments. Mounted at /api/admin/payments behind authenticate.
const router = Router();
const idParam = z.object({ id: f.uuid });

const METHODS = ["bank_transfer", "cash", "card", "cheque", "complimentary", "other"];

/** The money fields of a payment, also used when enrolling with a payment. */
const paymentFields = {
  amountMinor: z.number().int().min(0).max(100_000_000),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Use a 3-letter currency code"),
  method: z.enum(METHODS),
  reference: z.string().trim().max(200).optional(),
  note: z.string().trim().max(500).optional(),
  // When the money was received; defaults to now.
  paidAt: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).optional(),
};

const dateParam = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const filters = z.object({
  q: z.string().trim().max(100).optional(),
  purpose: z.enum(["course", "retake_fee"]).optional(),
  method: z.enum([...METHODS, "online"]).optional(),
  status: z.enum(["paid", "voided"]).optional(),
  courseId: f.uuid.optional(),
  userId: f.uuid.optional(),
  enrolmentId: f.uuid.optional(),
  assessmentId: f.uuid.optional(),
  from: dateParam.optional(),
  to: dateParam.optional(),
  sort: z.enum(["newest", "oldest", "amount"]).default("newest"),
});

router.get("/", requirePermission("payments.read"), validate({ query: paginationSchema.extend(filters.shape) }), async (req, res) => {
  res.json(await payments.listPayments({ ...req.valid.query, courseIds: req.courseIds }));
});

router.get("/export", requirePermission("payments.read"), validate({ query: filters }), async (req, res) => {
  sendCsv(res, datedFilename("payments"), await payments.exportPayments(req.user, { ...req.valid.query, courseIds: req.courseIds }, requestContext(req)));
});

router.param("id", scopeParam(COURSE_OF.payment, "Payment not found"));

router.get("/:id", requirePermission("payments.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await payments.getPayment(req.valid.params.id));
});

router.post(
  "/",
  requirePermission("payments.manage"),
  validate({
    body: z.discriminatedUnion("purpose", [
      z.object({ purpose: z.literal("course"), enrolmentId: f.uuid, ...paymentFields }),
      z.object({ purpose: z.literal("retake_fee"), assessmentId: f.uuid, userId: f.uuid, ...paymentFields }),
    ]),
  }),
  async (req, res) => {
    const b = req.valid.body;
    if (b.purpose === "course") await assertRecordInScope(req, COURSE_OF.enrolment, b.enrolmentId, "Enrolment not found");
    else await assertRecordInScope(req, COURSE_OF.assessment, b.assessmentId, "Assessment not found");
    res.status(201).json(await payments.recordPayment(req.user, req.valid.body, requestContext(req)));
  }
);

router.post(
  "/:id/void",
  requirePermission("payments.manage"),
  validate({ params: idParam, body: z.object({ reason: z.string().trim().min(1, "Give a reason").max(500) }) }),
  async (req, res) => {
    res.json(await payments.voidPayment(req.user, req.valid.params.id, req.valid.body.reason, requestContext(req)));
  }
);

module.exports = { paymentRoutes: router, paymentFields };
