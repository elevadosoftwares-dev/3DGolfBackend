const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const authenticate = require("../../middleware/authenticate");
const { singleFile, requireFile } = require("../../middleware/upload");
const { requestContext } = require("../../lib/http");
const f = require("../../lib/schemas");
const profile = require("../../lib/profile");
const me = require("./me.service");
const privacy = require("../privacy/privacy.service");

// The logged-in user's own account. Mounted at /api/admin/me and /api/app/me.
const router = Router();
router.use(authenticate);

router.get("/", async (req, res) => {
  res.json(await me.getMe(req.user.id));
});

router.patch(
  "/",
  validate({
    // Country and profession can be changed but not cleared (required for students).
    body: profile.withProfessionRule(
      z
        .object({
          firstName: f.name,
          lastName: f.name,
          phone: f.phone,
          country: profile.country,
          profession: profile.profession,
          professionOther: profile.professionOther,
        })
        .partial()
        .strict()
    ),
  }),
  async (req, res) => {
    res.json(await me.updateProfile(req.user.id, req.valid.body));
  }
);

// Profile photo: multipart/form-data with a PNG, JPEG or WebP image in the field "file" (max 10 MB).
router.post("/avatar", singleFile, requireFile, async (req, res) => {
  res.json(await me.setAvatar(req.user, req.file, requestContext(req)));
});

router.delete("/avatar", async (req, res) => {
  res.json(await me.removeAvatar(req.user, requestContext(req)));
});

router.post(
  "/change-password",
  validate({ body: z.object({ currentPassword: z.string().min(1).max(200), newPassword: f.password }) }),
  async (req, res) => {
    await me.changePassword(req.user, req.valid.body, requestContext(req));
    res.json({ message: "Password changed. Other devices have been signed out." });
  }
);

router.post(
  "/change-email",
  validate({ body: z.object({ newEmail: f.email, password: z.string().min(1).max(200) }) }),
  async (req, res) => {
    await me.requestEmailChange(req.user.id, req.valid.body);
    res.json({ message: "We have sent a confirmation link to your new email address." });
  }
);

router.get("/preferences", async (req, res) => {
  res.json(await me.getPreferences(req.user.id));
});

router.patch(
  "/preferences",
  validate({
    body: z
      .object({
        languageCode: z.string().max(10),
        timezone: z.string().max(64),
        captionsEnabled: z.boolean(),
        emailCourseUpdates: z.boolean(),
        emailAssessmentReminders: z.boolean(),
        emailCertificationNotices: z.boolean(),
        emailNewCourses: z.boolean(),
        emailLearningProgress: z.boolean(),
        emailNotifications: z.boolean(),
      })
      .partial()
      .strict(),
  }),
  async (req, res) => {
    res.json(await me.updatePreferences(req.user.id, req.valid.body));
  }
);

router.get("/sessions", async (req, res) => {
  res.json(await me.listSessions(req.user));
});

router.post("/sessions/revoke-others", async (req, res) => {
  await me.revokeOtherSessions(req.user);
  res.json({ message: "Signed out of all other devices." });
});

router.delete("/sessions/:id", validate({ params: z.object({ id: f.uuid }) }), async (req, res) => {
  await me.revokeSession(req.user, req.valid.params.id);
  res.status(204).end();
});

router.get("/consents", async (req, res) => {
  res.json(await me.getConsents(req.user.id));
});

router.post(
  "/consents",
  validate({
    body: z.object({ type: z.enum(["terms", "privacy_policy", "marketing"]), granted: z.boolean() }),
  }),
  async (req, res) => {
    res.json(await me.recordConsent(req.user.id, req.valid.body, requestContext(req)));
  }
);

// A copy of everything stored about the user (GDPR-style access request), as a JSON file.
router.get("/data-export", async (req, res) => {
  const data = await privacy.exportUserData(req.user.id);
  await privacy.auditExport(req.user, req.user.id, requestContext(req));
  res.set("Content-Type", "application/json; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="my-data-${new Date().toISOString().slice(0, 10)}.json"`);
  res.set("Cache-Control", "no-store");
  res.send(JSON.stringify(data, null, 2));
});

module.exports = router;
