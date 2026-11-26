const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const { sendCsv, datedFilename } = require("../../lib/csv");
const users = require("./users.service");

// Admin user management. Mounted at /api/admin/users behind authenticate.
const router = Router();
const idParam = validate({ params: z.object({ id: f.uuid }) });
// Built-in or custom role key; unknown roles are refused by the service (400 INVALID_ROLE).
const roleName = z.string().trim().min(1).max(50);

router.get(
  "/",
  requirePermission("users.read"),
  validate({
    query: paginationSchema.extend({
      q: z.string().trim().max(100).optional(),
      role: roleName.optional(),
      status: z.enum(["pending", "active", "inactive"]).optional(),
      sort: z.enum(["newest", "oldest", "name", "lastLogin"]).default("newest"),
    }),
  }),
  async (req, res) => {
    res.json(await users.listUsers(req.valid.query));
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
      sort: z.enum(["newest", "oldest", "name", "lastLogin"]).default("newest"),
    }),
  }),
  async (req, res) => {
    const csv = await users.exportUsers(req.user, req.valid.query, requestContext(req));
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
    body: z.object({ firstName: f.name, lastName: f.name, phone: f.phone, role: roleName }).partial().strict(),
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

router.post("/:id/revoke-sessions", requirePermission("users.manage"), idParam, async (req, res) => {
  await users.revokeSessions(req.user, req.valid.params.id, requestContext(req));
  res.json({ message: "User signed out of all devices." });
});

module.exports = router;
