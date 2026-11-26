const { Router } = require("express");
const { z } = require("zod");
const { query } = require("../../config/db");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { paginationSchema, paginated } = require("../../lib/http");

// Read-only audit log. Mounted at /api/admin/audit-logs behind authenticate.
const router = Router();

router.get(
  "/",
  requirePermission("audit.read"),
  validate({
    query: paginationSchema.extend({
      actorId: z.uuid().optional(),
      action: z.string().max(100).optional(),
      entityType: z.string().max(50).optional(),
      entityId: z.string().max(100).optional(),
      from: z.iso.datetime({ offset: true }).optional(),
      to: z.iso.datetime({ offset: true }).optional(),
    }),
  }),
  async (req, res) => {
    const { page, pageSize, actorId, action, entityType, entityId, from, to } = req.valid.query;
    const filters = [
      ["a.actor_id = $", actorId],
      ["a.action = $", action],
      ["a.entity_type = $", entityType],
      ["a.entity_id = $", entityId],
      ["a.created_at >= $", from],
      ["a.created_at < $", to],
    ];
    const where = [];
    const values = [];
    for (const [sql, value] of filters) {
      if (value === undefined) continue;
      values.push(value);
      where.push(sql + values.length);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const total = (await query(`SELECT COUNT(*)::int AS total FROM audit_logs a ${whereSql}`, values)).rows[0].total;
    values.push(pageSize, (page - 1) * pageSize);
    const { rows } = await query(
      `SELECT a.id, a.action, a.entity_type, a.entity_id, a.before_data, a.after_data,
              a.ip_address, a.user_agent, a.created_at, a.actor_role,
              u.id AS actor_id, u.email AS actor_email, u.first_name || ' ' || u.last_name AS actor_name
       FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
       ${whereSql}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );
    const data = rows.map((r) => ({
      id: Number(r.id),
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      before: r.before_data,
      after: r.after_data,
      actor: r.actor_id ? { id: r.actor_id, email: r.actor_email, name: r.actor_name, role: r.actor_role } : null,
      ipAddress: r.ip_address,
      userAgent: r.user_agent,
      createdAt: r.created_at,
    }));
    res.json(paginated(data, total, { page, pageSize }));
  }
);

module.exports = router;
