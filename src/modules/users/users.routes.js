const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const profile = require("../../lib/profile");
const { sendCsv, datedFilename } = require("../../lib/csv");
const users = require("./users.service");
const staff = require("../courses/staff.service");
const privacy = require("../privacy/privacy.service");
const { query } = require("../../config/db");
const { notFound } = require("../../lib/errors");

// Admin user management. Mounted at /api/admin/users behind authenticate.
const router = Router();
const idParam = validate({ params: z.object({ id: f.uuid }) });
// Built-in or custom role key; unknown roles are refused by the service (400 INVALID_ROLE).
const roleName = z.string().trim().min(1).max(50);

// Staff limited to assigned courses only reach students of those courses.
router.param("id", async (req, res, next, id) => {
  if (!req.courseIds || id === req.user.id) return next();
  try {
    const { rows } = await query(
      "SELECT 1 FROM enrolments WHERE user_id = $1 AND course_id = ANY($2::uuid[]) LIMIT 1",
      [id, req.courseIds]
    );
    if (!rows[0]) throw notFound("User not found");
  } catch (err) {
    if (err.code !== "22P02") throw err;
  }
  next();
});

router.get(
  "/",
  requirePermission("users.read"),
  validate({
    query: paginationSchema.extend({
      q: z.string().trim().max(100).optional(),
      role: roleName.optional(),
      status: z.enum(["pending", "active", "inactive"]).optional(),
      country: profile.country.optional(),
      profession: profile.profession.optional(),
      sort: z.enum(["newest", "oldest", "name", "lastLogin"]).default("newest"),
    }),
  }),
  async (req, res) => {
    res.json(await users.listUsers({ ...req.valid.query, courseIds: req.courseIds }));
  }
);

router.get(
  "/export",
  requirePermission("users.read"),
  validate({
    query: z.object({
      q: z.string().trim().max(100).optional(),
      role: roleName.optional(),
      status: z.enum(["pending", "active", "inactive"]).optional(),
      country: profile.country.optional(),
      profession: profile.profession.optional(),
      sort: z.enum(["newest", "oldest", "name", "lastLogin"]).default("newest"),
    }),
  }),
  async (req, res) => {
    const csv = await users.exportUsers(req.user, { ...req.valid.query, courseIds: req.courseIds }, requestContext(req));
    sendCsv(res, datedFilename(req.valid.query.role ? `${req.valid.query.role}s` : "users"), csv);
  }
);

router.get("/:id", requirePermission("users.read"), idParam, async (req, res) => {
  res.json(await users.getUser(req.valid.params.id));
});

router.post(
  "/",
  requirePermission("users.manage"),
  validate({
    body: z.object({
      email: f.email,
      firstName: f.name,
      lastName: f.name,
      phone: f.phone.optional(),
      role: roleName,
    }),
  }),
  async (req, res) => {
    res.status(201).json(await users.inviteUser(req.user, req.valid.body, requestContext(req)));
  }
);

router.patch(
  "/:id",
  requirePermission("users.manage"),
  validate({
    params: z.object({ id: f.uuid }),
    body: profile.withProfessionRule(
      z
        .object({
          firstName: f.name,
          lastName: f.name,
          phone: f.phone,
          role: roleName,
          country: profile.country,
          profession: profile.profession,
          professionOther: profile.professionOther,
        })
        .partial()
        .strict()
    ),
  }),
  async (req, res) => {
    res.json(await users.updateUser(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

router.post("/:id/activate", requirePermission("users.manage"), idParam, async (req, res) => {
  res.json(await users.setStatus(req.user, req.valid.params.id, "active", requestContext(req)));
});

router.post("/:id/deactivate", requirePermission("users.manage"), idParam, async (req, res) => {
  res.json(await users.setStatus(req.user, req.valid.params.id, "inactive", requestContext(req)));
});

router.post("/:id/resend-invite", requirePermission("users.manage"), idParam, async (req, res) => {
  await users.resendInvite(req.user, req.valid.params.id, requestContext(req));
  res.json({ message: "Invitation sent." });
});

router.post("/:id/send-password-reset", requirePermission("users.manage"), idParam, async (req, res) => {
  await users.sendPasswordReset(req.user, req.valid.params.id, requestContext(req));
  res.json({ message: "Password reset email sent." });
});

// The user's own settings (language, time zone, captions, emails), consents and devices.
router.get("/:id/settings", requirePermission("users.read"), idParam, async (req, res) => {
  res.json(await users.getUserSettings(req.valid.params.id));
});

router.post("/:id/revoke-sessions", requirePermission("users.manage"), idParam, async (req, res) => {
  await users.revokeSessions(req.user, req.valid.params.id, requestContext(req));
  res.json({ message: "User signed out of all devices." });
});

// ---- Courses a staff member is assigned to ----------------------------------
router.get("/:id/courses", requirePermission("users.read"), idParam, async (req, res) => {
  res.json(await staff.coursesOfStaff(req.valid.params.id));
});

router.put(
  "/:id/courses",
  requirePermission("users.manage"),
  validate({ params: z.object({ id: f.uuid }), body: z.object({ courseIds: z.array(f.uuid).max(500) }) }),
  async (req, res) => {
    res.json(await staff.setStaffCourses(req.user, req.valid.params.id, req.valid.body.courseIds, requestContext(req)));
  }
);

// ---- Personal data (data requests) -------------------------------------------
// A copy of everything stored about the user, as a JSON file.
router.get("/:id/data-export", requirePermission("users.manage"), idParam, async (req, res) => {
  const data = await privacy.exportUserData(req.valid.params.id);
  await privacy.auditExport(req.user, req.valid.params.id, requestContext(req));
  res.set("Content-Type", "application/json; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="personal-data-${req.valid.params.id.slice(0, 8)}.json"`);
  res.set("Cache-Control", "no-store");
  res.send(JSON.stringify(data, null, 2));
});

// Closes a student's account on request (can't be undone).
router.post(
  "/:id/anonymise",
  requirePermission("users.manage"),
  validate({
    params: z.object({ id: f.uuid }),
    body: z.object({
      reason: z.string().trim().max(500).optional(),
      // The data request it answers; it is kept (without its messages) and resolved.
      ticketId: f.uuid.optional(),
    }),
  }),
  async (req, res) => {
    await privacy.anonymiseUser(req.user, req.valid.params.id, req.valid.body, requestContext(req));
    res.json(await users.getUser(req.valid.params.id));
  }
);

module.exports = router;
