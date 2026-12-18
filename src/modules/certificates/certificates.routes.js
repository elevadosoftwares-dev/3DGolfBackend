const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { verifyLimiter } = require("../../middleware/rateLimit");
const { requestContext, paginationSchema } = require("../../lib/http");
const { sendCsv, datedFilename } = require("../../lib/csv");
const f = require("../../lib/schemas");
const certs = require("./certificates.service");
const { scopeParam, COURSE_OF, assertRecordInScope } = require("../../lib/scope");

const idParam = z.object({ id: f.uuid });
const reason = z.string().trim().min(1, "Give a reason").max(500);
const optionalText = (max) => z.string().trim().max(max).transform((s) => s || null).nullable();

/** Sends a PDF; `download` makes browsers save it rather than show it. */
function sendPdf(res, { number, pdf }, download = true) {
  res.set({
    "Content-Type": "application/pdf",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="certificate-${number}.pdf"`,
    "Cache-Control": "private, no-store",
  });
  res.send(pdf);
}

// ---- Templates: /api/admin/certificate-templates --------------------------
const percent = z.number().min(0).max(100);
const textField = z.object({
  show: z.boolean(),
  x: percent,
  y: percent,
  size: z.number().min(6).max(96),
  align: z.enum(["left", "center", "right"]),
  bold: z.boolean(),
}).strict();
const designLayout = z.object({
  textColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Use a colour like #1F2328"),
  showLabels: z.boolean(),
  fields: z.object({
    studentName: textField,
    credentialName: textField,
    courseTitle: textField,
    awardedAt: textField,
    expiresAt: textField,
    certificateNumber: textField,
    qrCode: z.object({ show: z.boolean(), x: percent, y: percent, size: z.number().min(24).max(200) }).strict(),
  }).strict(),
}).strict();
const templateRoutes = Router();
const templateFields = {
  name: z.string().trim().min(1, "Required").max(120),
  heading: z.string().trim().min(1, "Required").max(120),
  statement: z.string().trim().min(1, "Required").max(300),
  footerText: optionalText(500),
  signatoryName: optionalText(120),
  signatoryTitle: optionalText(120),
  logoAssetId: f.uuid.nullable(),
  signatureAssetId: f.uuid.nullable(),
  accentColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Use a colour like #3F8F1F"),
  // The client's own design (PDF, PNG or JPEG from the media library) and where the details go on it.
  designAssetId: f.uuid.nullable(),
  designLayout: designLayout,
  // The printed texts in other languages: { "ta": { heading, statement, footerText, signatoryTitle } }
  translations: z.record(
    f.languageCode,
    z.object({
      heading: z.string().trim().max(120).nullable().optional(),
      statement: z.string().trim().max(300).nullable().optional(),
      footerText: z.string().trim().max(500).nullable().optional(),
      signatoryTitle: z.string().trim().max(120).nullable().optional(),
    })
  ),
};
const templateCreate = z.object(templateFields).partial().required({ name: true });
const templatePatch = z.object(templateFields).partial();

templateRoutes.get("/", requirePermission("certificates.read"), async (req, res) => {
  res.json(await certs.listTemplates());
});
templateRoutes.post("/", requirePermission("certificates.templates"), validate({ body: templateCreate }), async (req, res) => {
  res.status(201).json(await certs.createTemplate(req.user, req.valid.body, requestContext(req)));
});
templateRoutes.get("/:id", requirePermission("certificates.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await certs.getTemplate(req.valid.params.id));
});
// A sample certificate drawn with the template, shown in the browser.
templateRoutes.get("/:id/preview", requirePermission("certificates.read"), validate({ params: idParam }), async (req, res) => {
  sendPdf(res, { number: "sample", pdf: await certs.previewTemplate(req.valid.params.id) }, false);
});
// The same, with unsaved design changes (the admin screen's "Preview" while editing).
templateRoutes.post(
  "/:id/preview",
  requirePermission("certificates.read"),
  validate({ params: idParam, body: z.object({ designAssetId: f.uuid.nullable().optional(), designLayout: designLayout.optional() }).strict() }),
  async (req, res) => {
    sendPdf(res, { number: "sample", pdf: await certs.previewTemplate(req.valid.params.id, req.valid.body) }, false);
  }
);
templateRoutes.patch("/:id", requirePermission("certificates.templates"), validate({ params: idParam, body: templatePatch }), async (req, res) => {
  res.json(await certs.updateTemplate(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
});
templateRoutes.delete("/:id", requirePermission("certificates.templates"), validate({ params: idParam }), async (req, res) => {
  await certs.deleteTemplate(req.user, req.valid.params.id, requestContext(req));
  res.status(204).end();
});

// ---- Course settings: /api/admin/courses/:courseId/certificate-settings ----
const courseSettingsRoutes = Router({ mergeParams: true });
const courseParam = z.object({ courseId: f.uuid });
courseSettingsRoutes.get("/", requirePermission("certificates.read"), validate({ params: courseParam }), async (req, res) => {
  res.json(await certs.getCourseSettings(req.valid.params.courseId));
});
courseSettingsRoutes.put(
  "/",
  requirePermission("certificates.templates"),
  validate({
    params: courseParam,
    body: z.object({
      enabled: z.boolean(),
      templateId: f.uuid.nullable(),
      credentialName: optionalText(200),
      // { "ta": "credential name in Tamil" }; left out = keep the saved ones.
      credentialNameTranslations: z.record(f.languageCode, z.string().trim().max(200)).optional(),
      validityMonths: z.number().int().min(1).max(600).nullable(),
      // Renewal (left out = keep the saved rules and options).
      renewBeforeDays: z.number().int().min(0).max(3650).optional(),
      // null = renew any time after expiry; 0 = not after expiry
      renewGraceDays: z.number().int().min(0).max(3650).nullable().optional(),
      renewalExpiryFrom: z.enum(["expiry", "renewal"]).optional(),
      // The whole list, in order; replaces the saved options.
      renewalOptions: z
        .array(
          z.object({
            courseId: f.uuid,
            title: optionalText(200).optional(),
            freeAccess: z.boolean().default(false),
          })
        )
        .max(10)
        .optional(),
    }),
  }),
  async (req, res) => {
    res.json(await certs.saveCourseSettings(req.user, req.valid.params.courseId, req.valid.body, requestContext(req)));
  }
);

// ---- Register and actions: /api/admin/certificates ------------------------
const adminRoutes = Router();
adminRoutes.param("id", scopeParam(COURSE_OF.certificate, "Certificate not found"));
const dateParam = z.iso.datetime({ offset: true }).transform((s) => new Date(s));
const filters = z.object({
  q: z.string().trim().max(100).optional(),
  courseId: f.uuid.optional(),
  userId: f.uuid.optional(),
  enrolmentId: f.uuid.optional(),
  status: z.enum(["active", "expired", "revoked", "superseded"]).optional(),
  issueType: z.enum(["automatic", "manual", "reissue"]).optional(),
  override: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  renewal: z.enum(["requested"]).optional(),
  from: dateParam.optional(),
  to: dateParam.optional(),
  sort: z.enum(["newest", "oldest", "expiring"]).default("newest"),
});

adminRoutes.get("/", requirePermission("certificates.read"), validate({ query: paginationSchema.extend(filters.shape) }), async (req, res) => {
  res.json(await certs.listCertificates({ ...req.valid.query, courseIds: req.courseIds }));
});
adminRoutes.get("/export", requirePermission("certificates.read"), validate({ query: filters }), async (req, res) => {
  sendCsv(res, datedFilename("certificates"), await certs.exportCertificates(req.user, { ...req.valid.query, courseIds: req.courseIds }, requestContext(req)));
});
// Requirements and certificate history for one enrolment (before issuing by hand).
adminRoutes.get("/eligibility", requirePermission("certificates.read"), validate({ query: z.object({ enrolmentId: f.uuid }) }), async (req, res) => {
  await assertRecordInScope(req, COURSE_OF.enrolment, req.valid.query.enrolmentId, "Enrolment not found");
  res.json(await certs.enrolmentCertificate(req.valid.query.enrolmentId));
});
adminRoutes.get("/:id", requirePermission("certificates.read"), validate({ params: idParam }), async (req, res) => {
  res.json(await certs.getCertificate(req.valid.params.id));
});
adminRoutes.get("/:id/pdf", requirePermission("certificates.read"), validate({ params: idParam }), async (req, res) => {
  sendPdf(res, await certs.certificatePdf(req.valid.params.id));
});
adminRoutes.post(
  "/",
  requirePermission("certificates.issue"),
  validate({ body: z.object({ enrolmentId: f.uuid, reason, override: z.boolean().default(false) }) }),
  async (req, res) => {
    await assertRecordInScope(req, COURSE_OF.enrolment, req.valid.body.enrolmentId, "Enrolment not found");
    res.status(201).json(await certs.issueManually(req.user, req.valid.body, requestContext(req)));
  }
);
adminRoutes.post(
  "/:id/reissue",
  requirePermission("certificates.issue"),
  validate({
    params: idParam,
    body: z.object({ reason, expiresAt: z.iso.datetime({ offset: true }).transform((s) => new Date(s)).nullable().optional() }),
  }),
  async (req, res) => {
    res.status(201).json(await certs.reissue(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);
adminRoutes.post(
  "/:id/renewal-request/dismiss",
  requirePermission("certificates.issue"),
  validate({ params: idParam, body: z.object({ note: optionalText(500).optional() }) }),
  async (req, res) => {
    res.json(await certs.dismissRenewal(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);
adminRoutes.post(
  "/:id/revoke",
  requirePermission("certificates.revoke"),
  validate({ params: idParam, body: z.object({ reason }) }),
  async (req, res) => {
    res.json(await certs.revoke(req.user, req.valid.params.id, req.valid.body.reason, requestContext(req)));
  }
);

// ---- Students: /api/app/certificates and /api/app/courses/:courseId/certificate
const studentRoutes = Router();
studentRoutes.get("/", async (req, res) => {
  res.json(await certs.listMine(req.user.id));
});
// The link in certificate expiry reminders leads here (unless a renewal URL is set).
studentRoutes.post(
  "/:id/renewal-request",
  validate({ params: idParam, body: z.object({ note: optionalText(1000).optional() }) }),
  async (req, res) => {
    res.status(201).json(await certs.requestRenewal(req.user.id, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);
// Renewal: start with one of the course's options (starting another replaces it), or stop.
studentRoutes.post(
  "/:id/renewal",
  validate({ params: idParam, body: z.object({ optionId: f.uuid }) }),
  async (req, res) => {
    res.status(201).json(await certs.startRenewal(req.user.id, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);
studentRoutes.delete("/:id/renewal", validate({ params: idParam }), async (req, res) => {
  res.json(await certs.cancelRenewal(req.user.id, req.valid.params.id, requestContext(req)));
});
studentRoutes.get("/:id/pdf", validate({ params: idParam }), async (req, res) => {
  sendPdf(res, await certs.pdfForStudent(req.user.id, req.valid.params.id));
});

const studentCourseRoutes = Router({ mergeParams: true });
studentCourseRoutes.get("/", validate({ params: courseParam }), async (req, res) => {
  res.json(await certs.courseCertificateForStudent(req.user.id, req.valid.params.courseId));
});

// ---- Public: /api/public/certificates/:number ------------------------------
const publicRoutes = Router();
publicRoutes.get(
  "/:number",
  verifyLimiter,
  validate({ params: z.object({ number: z.string().trim().min(1).max(40) }) }),
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await certs.verify(req.valid.params.number));
  }
);

module.exports = { templateRoutes, courseSettingsRoutes, adminRoutes, studentRoutes, studentCourseRoutes, publicRoutes };
