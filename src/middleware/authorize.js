const { query } = require("../config/db");
const { forbidden } = require("../lib/errors");

// Role -> Set of permission keys, cached briefly to avoid a query per request.
const CACHE_TTL_MS = 60 * 1000;
const cache = new Map();

async function getRolePermissions(role) {
  const hit = cache.get(role);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.perms;
  const { rows } = await query(
    `SELECT rp.permission_key FROM role_permissions rp
     JOIN roles r ON r.id = rp.role_id WHERE r.name = $1`,
    [role]
  );
  const perms = new Set(rows.map((r) => r.permission_key));
  cache.set(role, { perms, at: Date.now() });
  return perms;
}

/** Call after changing a role's permissions so the change applies immediately. */
const clearPermissionCache = () => cache.clear();

/** Allows only the listed roles. Use after `authenticate`. */
const requireRole = (...roles) => (req, res, next) => {
  if (!roles.includes(req.user.role)) {
    throw forbidden("FORBIDDEN", "You do not have access to this resource");
  }
  next();
};

/** Students use the student app; every other role, built-in or custom, is staff. */
const isStaffRole = (role) => Boolean(role) && role !== "student";

/** Allows any staff role, including custom roles. Use after `authenticate`. */
const requireStaff = (req, res, next) => {
  if (!isStaffRole(req.user.role)) {
    throw forbidden("FORBIDDEN", "You do not have access to this resource");
  }
  next();
};

/** Requires every listed permission. The admin role always passes. Use after `authenticate`. */
const requirePermission = (...keys) => async (req, res, next) => {
  if (req.user.role === "admin") return next();
  const perms = await getRolePermissions(req.user.role);
  if (!keys.every((k) => perms.has(k))) {
    throw forbidden("FORBIDDEN", "You do not have permission to perform this action");
  }
  next();
};

module.exports = { requireRole, requireStaff, isStaffRole, requirePermission, getRolePermissions, clearPermissionCache };
