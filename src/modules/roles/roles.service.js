const { query, withTransaction } = require("../../config/db");
const { getRolePermissions, clearPermissionCache, isStaffRole } = require("../../middleware/authorize");
const { audit } = require("../../lib/audit");
const { AREAS, IMPLIES, PERMISSIONS, withImplied } = require("../../lib/permissions");
const { badRequest, conflict, forbidden, notFound } = require("../../lib/errors");
const { clearScopeCache } = require("../../lib/scope");

const ROLE_SQL = `
  SELECT r.id, r.name, r.label, r.description, r.is_system, r.course_scope, r.created_at, r.updated_at,
    COALESCE((SELECT array_agg(rp.permission_key ORDER BY rp.permission_key)
              FROM role_permissions rp WHERE rp.role_id = r.id), '{}') AS permissions,
    (SELECT COUNT(*)::int FROM users u WHERE u.role_id = r.id) AS user_count,
    (SELECT COUNT(*)::int FROM users u WHERE u.role_id = r.id AND u.status = 'active') AS active_user_count
  FROM roles r`;

const ORDER = Object.keys(PERMISSIONS);

function toRole(r) {
  const fullAccess = r.name === "admin";
  const staff = isStaffRole(r.name);
  return {
    id: r.id,
    name: r.name,
    label: r.label,
    description: r.description,
    isSystem: r.is_system,
    // The admin role always has every permission, whatever is stored.
    fullAccess,
    // Students sign in to the student app; permissions only apply to the admin panel.
    portal: staff ? "admin" : "app",
    permissionsEditable: staff && !fullAccess,
    // 'all' courses, or only 'assigned' ones (course_staff). null for students.
    courseScope: !staff ? null : fullAccess ? "all" : r.course_scope,
    deletable: !r.is_system,
    permissions: fullAccess ? [...ORDER] : [...r.permissions].sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b)),
    userCount: r.user_count,
    activeUserCount: r.active_user_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const PORTAL_ORDER = { admin: 0, instructor: 1 };
function sortRoles(roles) {
  // Admin, instructor, custom roles A–Z, then student last.
  const rank = (r) => (r.name === "student" ? 3 : PORTAL_ORDER[r.name] ?? 2);
  return roles.sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label));
}

async function listRoles() {
  const { rows } = await query(ROLE_SQL);
  return sortRoles(rows.map(toRole));
}

async function getRole(db, name) {
  const { rows } = await db.query(`${ROLE_SQL} WHERE r.name = $1`, [name]);
  if (!rows[0]) throw notFound("Role not found");
  return toRole(rows[0]);
}

/** The permission catalogue as people see it: areas with access levels. */
function catalog() {
  return {
    areas: AREAS.map((a) => ({ available: true, sensitive: false, ...a })),
    implies: IMPLIES,
  };
}

/**
 * Staff who aren't admins may only hand out permissions they have themselves, and may not
 * change their own role, so nobody can raise their own access.
 */
async function assertMayGrant(actor, keys, roleName) {
  if (actor.role === "admin") return;
  if (roleName && roleName === actor.role) {
    throw forbidden("OWN_ROLE", "You can't change the role you have yourself. Ask an admin.");
  }
  const mine = await getRolePermissions(actor.role);
  const missing = keys.filter((k) => !mine.has(k));
  if (missing.length) {
    throw forbidden("PERMISSION_NOT_HELD", `You can only give permissions you have yourself (not: ${missing.join(", ")})`);
  }
}

function assertKnown(keys) {
  const unknown = keys.filter((k) => !PERMISSIONS[k]);
  if (unknown.length) throw badRequest("UNKNOWN_PERMISSION", `Unknown permissions: ${unknown.join(", ")}`);
}

/** Lower-case key from the label: "Finance team" → "finance_team" (unique, never a built-in name). */
async function uniqueKey(db, label) {
  const base =
    label
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 40) || "role";
  const { rows } = await db.query("SELECT name FROM roles WHERE name = $1 OR name LIKE $1 || '\\_%'", [base]);
  const taken = new Set(rows.map((r) => r.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
}

async function assertLabelFree(db, label, exceptName) {
  const { rows } = await db.query(
    "SELECT name FROM roles WHERE LOWER(label) = LOWER($1) AND ($2::varchar IS NULL OR name <> $2)",
    [label, exceptName ?? null]
  );
  if (rows[0]) throw conflict("ROLE_EXISTS", "A role with this name already exists");
}

async function createRole(actor, { label, description, copyFrom, permissions, courseScope }, ctx) {
  const role = await withTransaction(async (db) => {
    await assertLabelFree(db, label);
    let keys = permissions ?? [];
    let scope = courseScope;
    if (copyFrom) {
      const source = await getRole(db, copyFrom);
      if (!permissions) keys = source.permissions;
      if (!scope && source.courseScope) scope = source.courseScope;
    }
    scope = scope ?? "all";
    if (scope === "all") await assertMaySeeAllCourses(actor);
    assertKnown(keys);
    keys = withImplied(keys);
    await assertMayGrant(actor, keys);

    const name = await uniqueKey(db, label);
    const { rows } = await db.query(
      `INSERT INTO roles (name, label, description, is_system, course_scope) VALUES ($1, $2, $3, FALSE, $4) RETURNING id`,
      [name, label, description || null, scope]
    );
    await db.query(
      "INSERT INTO role_permissions (role_id, permission_key) SELECT $1, unnest($2::varchar[])",
      [rows[0].id, keys]
    );
    const created = await getRole(db, name);
    await audit(db, {
      actor,
      action: "role.created",
      entityType: "role",
      entityId: name,
      after: { label, description: description || null, permissions: created.permissions, courseScope: scope, copiedFrom: copyFrom ?? null },
      ctx,
    });
    return created;
  });
  clearPermissionCache();
  return role;
}

/** Only staff who see every course can give a role every course. */
async function assertMaySeeAllCourses(actor) {
  if (actor.role === "admin") return;
  const { rows } = await query("SELECT course_scope FROM roles WHERE name = $1", [actor.role]);
  if (rows[0]?.course_scope === "assigned") {
    throw forbidden("COURSE_SCOPE_NOT_HELD", "You only see your assigned courses, so you can't give a role every course");
  }
}

async function updateRole(actor, name, input, ctx) {
  const updated = await withTransaction(async (db) => {
    const before = await getRole(db, name);
    if (input.courseScope !== undefined && input.courseScope !== before.courseScope) {
      if (!before.permissionsEditable) throw badRequest("ROLE_FIXED", "This role's course access can't be changed");
      if (name === actor.role) throw forbidden("OWN_ROLE", "You can't change your own role");
      if (input.courseScope === "all") await assertMaySeeAllCourses(actor);
    }
    if (input.label !== undefined) await assertLabelFree(db, input.label, name);
    const sets = [];
    const values = [name];
    if (input.label !== undefined) {
      values.push(input.label);
      sets.push(`label = $${values.length}`);
    }
    if (input.description !== undefined) {
      values.push(input.description || null);
      sets.push(`description = $${values.length}`);
    }
    if (input.courseScope !== undefined && input.courseScope !== before.courseScope) {
      values.push(input.courseScope);
      sets.push(`course_scope = $${values.length}`);
    }
    if (!sets.length) return before;
    await db.query(`UPDATE roles SET ${sets.join(", ")}, updated_at = NOW() WHERE name = $1`, values);
    const after = await getRole(db, name);
    await audit(db, {
      actor,
      action: "role.updated",
      entityType: "role",
      entityId: name,
      before: { label: before.label, description: before.description, courseScope: before.courseScope },
      after: { label: after.label, description: after.description, courseScope: after.courseScope },
      ctx,
    });
    return after;
  });
  clearScopeCache();
  return updated;
}

/** Replaces the permissions of a role. Implied permissions are added (edit needs view). */
async function setPermissions(actor, name, requested, ctx) {
  if (name === "admin") throw badRequest("ADMIN_ROLE_FIXED", "The admin role always has full access");
  if (!isStaffRole(name)) {
    throw badRequest("STUDENT_ROLE_FIXED", "Students use the student app; admin-panel permissions don't apply to them");
  }
  const unique = [...new Set(requested)];
  assertKnown(unique);
  const keys = withImplied(unique);

  const role = await withTransaction(async (db) => {
    const before = await getRole(db, name);
    // Only what changes needs to be allowed: removing permissions you lack is fine for an admin only.
    const added = keys.filter((k) => !before.permissions.includes(k));
    const removed = before.permissions.filter((k) => !keys.includes(k));
    await assertMayGrant(actor, [...added, ...removed], name);

    await db.query("DELETE FROM role_permissions WHERE role_id = $1", [before.id]);
    await db.query("INSERT INTO role_permissions (role_id, permission_key) SELECT $1, unnest($2::varchar[])", [before.id, keys]);
    await db.query("UPDATE roles SET updated_at = NOW() WHERE id = $1", [before.id]);
    if (added.length || removed.length) {
      await audit(db, {
        actor,
        action: "role.permissions_updated",
        entityType: "role",
        entityId: name,
        before: { permissions: before.permissions },
        after: { permissions: keys, added, removed },
        ctx,
      });
    }
    return getRole(db, name);
  });
  clearPermissionCache();
  return role;
}

/**
 * Deletes a custom role. Its users must move to another role first, or be moved in the
 * same step with `moveTo`.
 */
async function deleteRole(actor, name, { moveTo }, ctx) {
  const result = await withTransaction(async (db) => {
    const role = await getRole(db, name);
    if (role.isSystem) throw conflict("SYSTEM_ROLE", "Built-in roles can't be deleted");
    await assertMayGrant(actor, role.permissions, name);
    let moved = 0;
    if (role.userCount > 0) {
      if (!moveTo) {
        throw conflict("ROLE_IN_USE", `${role.userCount} user${role.userCount === 1 ? " has" : "s have"} this role. Choose a role to move them to.`);
      }
      if (moveTo === name) throw badRequest("INVALID_ROLE", "Choose a different role to move the users to");
      const target = await getRole(db, moveTo);
      if (!isStaffRole(target.name)) throw badRequest("INVALID_ROLE", "Staff can only be moved to another staff role");
      if (target.fullAccess && actor.role !== "admin") throw forbidden("FORBIDDEN", "Only admins can give the admin role");
      await assertMayGrant(actor, target.permissions);
      moved = (
        await db.query("UPDATE users SET role_id = $2 WHERE role_id = $1", [role.id, target.id])
      ).rowCount;
    }
    await db.query("DELETE FROM roles WHERE id = $1", [role.id]);
    await audit(db, {
      actor,
      action: "role.deleted",
      entityType: "role",
      entityId: name,
      before: { label: role.label, description: role.description, permissions: role.permissions },
      after: moved ? { movedUsers: moved, movedTo: moveTo } : null,
      ctx,
    });
    return { moved };
  });
  clearPermissionCache();
  return result;
}

module.exports = { listRoles, getRole: (name) => getRole({ query }, name), catalog, createRole, updateRole, setPermissions, deleteRole };
