const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const { sendCsv, datedFilename } = require("../../lib/csv");
const f = require("../../lib/schemas");
const { TEMPLATES, CATEGORIES } = require("./catalog");
const svc = require("./notifications.service");

const read = requirePermission("notifications.read");
const manage = requirePermission("notifications.manage");
const idParam = z.object({ id: f.uuid });
const keyParam = z.object({ key: z.string().max(60) });
const langParam = keyParam.extend({ lang: z.string().trim().min(2).max(10) });
const dateParam = z.iso.datetime({ offset: true }).or(z.iso.date()).transform((s) => new Date(s));

const subject = z.string().trim().min(1, "Required").max(200);
const body = z.string().trim().min(1, "Required").max(20000);
const language = z.string().trim().min(2).max(10).default("en");

// ---- Templates: /api/admin/email-templates ---------------------------------
const templateRoutes = Router();
templateRoutes.get("/", read, async (req, res) => res.json(await svc.listTemplates()));
templateRoutes.get("/:key", read, validate({ params: keyParam }), async (req, res) => res.json(await svc.getTemplate(req.valid.params.key)));
templateRoutes.put(
  "/:key/translations/:lang",
  manage,
  validate({ params: langParam, body: z.object({ subject, body }) }),
  async (req, res) => {
    const { key, lang } = req.valid.params;
    res.json(await svc.saveTranslation(req.user, key, lang, req.valid.body, requestContext(req)));
  }
);
templateRoutes.delete("/:key/translations/:lang", manage, validate({ params: langParam }), async (req, res) => {
  res.json(await svc.resetTranslation(req.user, req.valid.params.key, req.valid.params.lang, requestContext(req)));
});
templateRoutes.patch("/:key", manage, validate({ params: keyParam, body: z.object({ enabled: z.boolean() }) }), async (req, res) => {
  res.json(await svc.setEnabled(req.user, req.valid.params.key, req.valid.body.enabled, requestContext(req)));
});
// Unsaved text may be sent to see it filled in before saving (both subject and body).
const draft = z.object({ language, subject: z.string().max(200).optional(), body: z.string().max(20000).optional() });
templateRoutes.post("/:key/preview", read, validate({ params: keyParam, body: draft }), async (req, res) => {
  res.json(await svc.previewTemplate(req.valid.params.key, req.valid.body));
});
templateRoutes.post("/:key/test", manage, validate({ params: keyParam, body: draft }), async (req, res) => {
  res.status(202).json(await svc.sendTest(req.user, req.valid.params.key, req.valid.body, requestContext(req)));
});

// ---- Settings: /api/admin/notification-settings ----------------------------
const days = z
  .array(z.number().int().min(1, "At least 1 day").max(365, "At most 365 days"))
  .max(5, "At most 5 reminders");
const settingsRoutes = Router();
settingsRoutes.get("/", read, async (req, res) => res.json(await svc.getSettings()));
settingsRoutes.put(
  "/",
  manage,
  validate({
    body: z.object({
      courseExpiryDays: days,
      certificateExpiryDays: days,
      retakeDeadlineDays: days,
      renewalUrl: z
        .string()
        .trim()
        .max(500)
        .refine((s) => s === "" || /^https?:\/\/\S+$/i.test(s), "Enter a full link starting with https://")
        .transform((s) => s || null)
        .nullable(),
      maxAttempts: z.number().int().min(1).max(10),
    }),
  }),
  async (req, res) => res.json(await svc.saveSettings(req.user, req.valid.body, requestContext(req)))
);

// ---- Log: /api/admin/notifications ------------------------------------------
const filters = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(["queued", "sending", "sent", "failed", "skipped", "cancelled"]).optional(),
  templateKey: z.enum(Object.keys(TEMPLATES)).optional(),
  category: z.enum(CATEGORIES).optional(),
  userId: f.uuid.optional(),
  relatedType: z.string().max(40).optional(),
  relatedId: f.uuid.optional(),
  from: dateParam.optional(),
  to: dateParam.optional(),
});
const logRoutes = Router();
logRoutes.get("/", read, validate({ query: paginationSchema.extend(filters.shape) }), async (req, res) => {
  res.json(await svc.listNotifications(req.valid.query));
});
logRoutes.get("/summary", read, async (req, res) => res.json(await svc.summary()));
logRoutes.get("/export", read, validate({ query: filters }), async (req, res) => {
  sendCsv(res, datedFilename("emails"), await svc.exportNotifications(req.user, req.valid.query, requestContext(req)));
});
// Runs the reminder check and sends what is due (what the background timer does).
logRoutes.post("/run", manage, async (req, res) => res.json(await svc.runNow(req.user, requestContext(req))));
logRoutes.post("/retry-failed", manage, validate({ body: filters.omit({ status: true }).partial() }), async (req, res) => {
  res.json(await svc.retryFailed(req.user, req.valid.body, requestContext(req)));
});
logRoutes.get("/:id", read, validate({ params: idParam }), async (req, res) => res.json(await svc.getNotification(req.valid.params.id)));
logRoutes.post("/:id/retry", manage, validate({ params: idParam }), async (req, res) => {
  res.json(await svc.retry(req.user, req.valid.params.id, requestContext(req)));
});
logRoutes.post("/:id/cancel", manage, validate({ params: idParam }), async (req, res) => {
  res.json(await svc.cancel(req.user, req.valid.params.id, requestContext(req)));
});

// ---- Announcements: /api/admin/courses/:courseId/announcements -------------
const courseParam = z.object({ courseId: f.uuid });
const announce = requirePermission("announcements.manage");
const announcementRoutes = Router({ mergeParams: true });
announcementRoutes.get("/", announce, validate({ params: courseParam, query: paginationSchema }), async (req, res) => {
  res.json(await svc.listAnnouncements(req.valid.params.courseId, req.valid.query));
});
announcementRoutes.post(
  "/",
  announce,
  validate({
    params: courseParam,
    body: z.object({
      title: z.string().trim().min(1, "Required").max(200),
      body: z.string().trim().min(1, "Required").max(10000),
      audience: z.enum(["active", "all"]).default("active"),
      // The same announcement in other languages: { "ta": { title, body } }
      translations: z
        .record(
          f.languageCode,
          z.object({ title: z.string().trim().min(1, "Required").max(200), body: z.string().trim().min(1, "Required").max(10000) })
        )
        .default({}),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await svc.createAnnouncement(req.user, req.valid.params.courseId, req.valid.body, requestContext(req)));
  }
);
announcementRoutes.delete("/:id", announce, validate({ params: courseParam.extend(idParam.shape) }), async (req, res) => {
  await svc.deleteAnnouncement(req.user, req.valid.params.courseId, req.valid.params.id, requestContext(req));
  res.status(204).end();
});

// ---- Students: /api/app/courses/:courseId/announcements --------------------
const studentAnnouncementRoutes = Router({ mergeParams: true });
studentAnnouncementRoutes.get("/", validate({ params: courseParam, query: paginationSchema }), async (req, res) => {
  res.json(await svc.announcementsForStudent(req.user.id, req.valid.params.courseId, req.valid.query));
});

module.exports = { templateRoutes, settingsRoutes, logRoutes, announcementRoutes, studentAnnouncementRoutes };
