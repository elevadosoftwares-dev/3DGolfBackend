/**
 * Writes an audit log row. Pass the transaction client as `db` so the log is
 * committed or rolled back together with the change it describes.
 */
async function audit(db, { actor, action, entityType, entityId, before = null, after = null, ctx = {} }) {
  await db.query(
    `INSERT INTO audit_logs (actor_id, actor_role, action, entity_type, entity_id, before_data, after_data, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      actor?.id ?? null,
      actor?.role ?? null,
      action,
      entityType,
      entityId == null ? null : String(entityId),
      before && JSON.stringify(before),
      after && JSON.stringify(after),
      ctx.ip ?? null,
      ctx.userAgent ?? null,
    ]
  );
}

module.exports = { audit };
