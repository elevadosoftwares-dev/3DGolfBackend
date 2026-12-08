const { Router } = require("express");
const { z } = require("zod");
const { query } = require("../../config/db");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext } = require("../../lib/http");
const roles = require("./roles.service");

// Roles & permissions. Mounted at /api/admin/roles behind authenticate + staff.
const router = Router();
const nameParam = z.object({ name: z.string().max(50) });
const label = z.string().trim().min(2, "Use at least 2 characters").max(60);
const description = z.string().trim().max(300).optional().nullable();
const permissionList = z.array(z.string().max(100)).max(200);

router.get("/", requirePermission("users.read"), async (req, res) => {
  res.json(await roles.listRoles());
});

router.get("/permissions", requirePermission("users.read"), async (req, res) => {
  const { rows } = await query("SELECT key, description FROM permissions ORDER BY key");
  res.json(rows);
});

// Areas with access levels (No access / View only / Can edit / Full access) for the editor.
router.get("/areas", requirePermission("users.read"), async (req, res) => {
  res.json(roles.catalog());
});

router.get("/:name", requirePermission("users.read"), validate({ params: nameParam }), async (req, res) => {
  res.json(await roles.getRole(req.valid.params.name));
});

// New staff role, empty or copied from another role.
router.post(
  "/",
  requirePermission("roles.manage"),
  validate({
    body: z.object({
      label,
      description,
      copyFrom: z.string().max(50).optional(),
      permissions: permissionList.optional(),
      courseScope: z.enum(["all", "assigned"]).optional(),
    }),
  }),
  async (req, res) => {
    res.status(201).json(await roles.createRole(req.user, req.valid.body, requestContext(req)));
  }
);

router.patch(
  "/:name",
  requirePermission("roles.manage"),
  validate({
    params: nameParam,
    body: z.object({ label: label.optional(), description, courseScope: z.enum(["all", "assigned"]).optional() }),
  }),
  async (req, res) => {
    res.json(await roles.updateRole(req.user, req.valid.params.name, req.valid.body, requestContext(req)));
  }
);

// Replaces the permission list of a role (e.g. what instructors may do).
router.put(
  "/:name/permissions",
  requirePermission("roles.manage"),
  validate({ params: nameParam, body: z.object({ permissions: permissionList }) }),
  async (req, res) => {
    res.json(
      await roles.setPermissions(req.user, req.valid.params.name, req.valid.body.permissions, requestContext(req))
    );
  }
);

// Custom roles only. Users with the role move to `moveTo` (required when there are any).
router.delete(
  "/:name",
  requirePermission("roles.manage"),
  validate({ params: nameParam, query: z.object({ moveTo: z.string().max(50).optional() }) }),
  async (req, res) => {
    res.json(await roles.deleteRole(req.user, req.valid.params.name, req.valid.query, requestContext(req)));
  }
);

module.exports = router;
