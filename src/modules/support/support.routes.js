const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const { scopeParam } = require("../../lib/scope");
const support = require("./support.service");

const idParam = z.object({ id: f.uuid });
const message = z.string().trim().min(1, "Write a message").max(10000, "Use at most 10,000 characters");
const subject = z.string().trim().min(3, "Write a short subject").max(200, "Use at most 200 characters");
const optionalText = (max) => z.string().trim().max(max).nullable().optional();

// ---------------------------------------------------------------------------
// /api/public/support — how to reach the team
// ---------------------------------------------------------------------------
const publicRoutes = Router();
publicRoutes.get("/", async (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json(await support.publicContact());
});

// ---------------------------------------------------------------------------
// /api/app/support — the student's own requests
// ---------------------------------------------------------------------------
const studentRoutes = Router();

studentRoutes.get(
  "/requests",
  validate({ query: z.object({ status: z.enum(["active", "resolved"]).optional() }) }),
  async (req, res) => res.json(await support.listMine(req.user.id, req.valid.query))
);

studentRoutes.post(
  "/requests",
  validate({
    body: z.object({
      category: z.enum(support.CATEGORIES),
      dataRequest: z.enum(support.DATA_REQUESTS).optional(),
      courseId: f.uuid.nullable().optional(),
      subject,
      message,
    }),
  }),
  async (req, res) => res.status(201).json(await support.createTicket(req.user, req.valid.body, requestContext(req)))
);

studentRoutes.get("/requests/:id", validate({ params: idParam }), async (req, res) => {
  res.json(await support.getMine(req.user.id, req.valid.params.id));
});

studentRoutes.post(
  "/requests/:id/messages",
  validate({ params: idParam, body: z.object({ message }) }),
  async (req, res) => res.json(await support.replyAsStudent(req.user, req.valid.params.id, req.valid.body, requestContext(req)))
);

studentRoutes.post("/requests/:id/resolve", validate({ params: idParam }), async (req, res) => {
  res.json(await support.resolveAsStudent(req.user, req.valid.params.id, requestContext(req)));
});

// ---------------------------------------------------------------------------
// /api/admin/support — the support inbox (support.manage)
// ---------------------------------------------------------------------------
const adminRoutes = Router();
const manage = requirePermission("support.manage");

// Staff limited to assigned courses only see requests about those courses.
adminRoutes.param(
  "id",
  scopeParam("SELECT COALESCE(course_id, '00000000-0000-0000-0000-000000000000') AS course_id FROM support_tickets WHERE id = $1", "Support request not found")
);

const filters = {
  q: z.string().trim().max(100).optional(),
  status: z.enum(["open", "answered", "resolved", "active"]).optional(),
  category: z.enum(support.CATEGORIES).optional(),
  // "me", "unassigned" or a staff user id
  assigned: z.union([z.enum(["me", "unassigned"]), f.uuid]).optional(),
  courseId: f.uuid.optional(),
  userId: f.uuid.optional(),
  sort: z.enum(["waiting", "newest", "updated"]).default("waiting"),
};

adminRoutes.get("/requests", manage, validate({ query: paginationSchema.extend(filters) }), async (req, res) => {
  res.json(await support.listTickets(req.user, { ...req.valid.query, courseIds: req.courseIds }));
});

adminRoutes.get("/summary", manage, async (req, res) => {
  res.json(await support.summary(req.user, req.courseIds));
});

adminRoutes.get("/staff", manage, async (req, res) => {
  res.json(await support.assignableStaff());
});

adminRoutes.get("/requests/:id", manage, validate({ params: idParam }), async (req, res) => {
  res.json(await support.getTicket(req.valid.params.id));
});

adminRoutes.post(
  "/requests/:id/messages",
  manage,
  validate({
    params: idParam,
    body: z.object({ message, internal: z.boolean().default(false), resolve: z.boolean().default(false) }),
  }),
  async (req, res) => res.json(await support.replyAsStaff(req.user, req.valid.params.id, req.valid.body, requestContext(req)))
);

adminRoutes.patch(
  "/requests/:id",
  manage,
  validate({
    params: idParam,
    body: z
      .object({
        status: z.enum(["open", "answered", "resolved"]),
        priority: z.enum(["low", "normal", "high"]),
        assignedTo: f.uuid.nullable(),
        category: z.enum(support.CATEGORIES),
        dataRequest: z.enum(support.DATA_REQUESTS),
        courseId: f.uuid.nullable(),
      })
      .partial()
      .strict()
      .refine((b) => Object.keys(b).length > 0, "Send at least one field"),
  }),
  async (req, res) => {
    res.json(await support.updateTicket(req.user, req.valid.params.id, req.valid.body, requestContext(req), req.courseIds));
  }
);

adminRoutes.get("/settings", manage, async (req, res) => {
  res.json(await support.getSettings());
});

adminRoutes.put(
  "/settings",
  manage,
  validate({
    body: z.object({
      contactEmail: z.union([f.email, z.literal("")]).nullable().optional(),
      contactPhone: z.union([f.phone, z.literal("")]).nullable().optional(),
      hours: optionalText(200),
      responseTimeHours: z.number().int().min(1).max(720).optional(),
      notifyEmail: z.union([f.email, z.literal("")]).nullable().optional(),
    }),
  }),
  async (req, res) => res.json(await support.saveSettings(req.user, req.valid.body, requestContext(req)))
);

module.exports = { publicRoutes, studentRoutes, adminRoutes };
