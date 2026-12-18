const { query, withTransaction } = require("../../config/db");
const { issueUserToken } = require("../../lib/userTokens");
const { USER_COLUMNS, findUserById, findUserByEmail, toPublicUser } = require("../../lib/users");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { badRequest, conflict, forbidden, notFound } = require("../../lib/errors");
const { revokeAllSessions } = require("../auth/auth.service");
const { getRolePermissions } = require("../../middleware/authorize");
const emails = require("../../lib/emails");
const { toCsv } = require("../../lib/csv");
const env = require("../../config/env");
const { TEMPLATES } = require("../notifications/catalog");

// Fields recorded in the audit log for before/after comparisons.
const snapshot = (u) => ({
  email: u.email,
  firstName: u.first_name,
  lastName: u.last_name,
  phone: u.phone,
  country: u.country_code,
  profession: u.profession,
  professionOther: u.profession_other,
  role: u.role,
  status: u.status,
});

async function getUserOr404(db, id) {
  const user = await findUserById(db, id);
  if (!user) throw notFound("User not found");
  return user;
}

/**
 * Only admins may manage admin accounts. Anyone else may only manage (or hand out) a role
 * that can't do anything they can't do themselves, so nobody can raise their own access.
 */
async function assertCanManage(actor, targetRole) {
  if (actor.role === "admin") return;
  if (targetRole === "admin") {
    throw forbidden("FORBIDDEN", "Only admins can manage admin accounts");
  }
  if (targetRole === actor.role) return;
  const [mine, theirs] = await Promise.all([getRolePermissions(actor.role), getRolePermissions(targetRole)]);
  const missing = [...theirs].filter((k) => !mine.has(k));
  if (missing.length) {
    throw forbidden("ROLE_TOO_POWERFUL", "This role can do things you can't, so only an admin can give it or manage its accounts");
  }
}

async function assertRoleExists(db, name) {
  const { rows } = await db.query("SELECT 1 FROM roles WHERE name = $1", [name]);
  if (!rows[0]) throw badRequest("INVALID_ROLE", "Unknown role");
}

function buildUserFilters({ q, role, status, country, profession, courseIds }) {
  const where = [];
  const values = [];
  if (courseIds) {
    // Staff limited to assigned courses see those courses' students only.
    values.push(courseIds);
    where.push(`r.name = 'student' AND EXISTS (SELECT 1 FROM enrolments e WHERE e.user_id = u.id AND e.course_id = ANY($${values.length}::uuid[]))`);
  }
  if (q) {
    values.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    const p = `$${values.length}`;
    where.push(`(u.email ILIKE ${p} OR u.first_name ILIKE ${p} OR u.last_name ILIKE ${p}
      OR (u.first_name || ' ' || u.last_name) ILIKE ${p})`);
  }
  if (role === "staff") {
    // Every role that uses the admin panel.
    where.push("r.name <> 'student'");
  } else if (role) {
    values.push(role);
    where.push(`r.name = $${values.length}`);
  }
  if (status) {
    values.push(status);
    where.push(`u.status = $${values.length}`);
  }
  if (country) {
    values.push(country);
    where.push(`u.country_code = $${values.length}`);
  }
  if (profession) {
    values.push(profession);
    where.push(`u.profession = $${values.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  return { whereSql, values };
}

const USER_ORDER_SQL = {
  newest: "u.created_at DESC",
  oldest: "u.created_at ASC",
  name: "u.last_name ASC, u.first_name ASC",
  lastLogin: "u.last_login_at DESC NULLS LAST",
};

async function listUsers({ sort, page, pageSize, ...filters }) {
  const { whereSql, values } = buildUserFilters(filters);
  const orderSql = USER_ORDER_SQL[sort];

  const countResult = await query(
    `SELECT COUNT(*)::int AS total FROM users u JOIN roles r ON r.id = u.role_id ${whereSql}`,
    values
  );
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `SELECT ${USER_COLUMNS} FROM users u JOIN roles r ON r.id = u.role_id
     ${whereSql} ORDER BY ${orderSql}, u.id
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(rows.map(toPublicUser), countResult.rows[0].total, { page, pageSize });
}

async function getUser(id) {
  return toPublicUser(await getUserOr404({ query }, id));
}

// Student email settings and the emails each one switches off (see notifications/catalog.js).
const EMAIL_SETTINGS = [
  ["emailCourseUpdates", "email_course_updates"],
  ["emailAssessmentReminders", "email_assessment_reminders"],
  ["emailCertificationNotices", "email_certification_notices"],
  ["emailNewCourses", "email_new_courses"],
  ["emailLearningProgress", "email_learning_progress"],
];

/**
 * What a user has chosen in their own account: preferences, consents and signed-in devices,
 * plus how many emails their settings held back. Read-only for staff.
 */
async function getUserSettings(id) {
  await getUserOr404({ query }, id);
  const [prefs, consents, sessions, skipped] = await Promise.all([
    query(
      `SELECT p.*, l.name AS language_name, l.native_name AS language_native_name
       FROM user_preferences p LEFT JOIN languages l ON l.code = p.language_code WHERE p.user_id = $1`,
      [id]
    ),
    query(
      `SELECT DISTINCT ON (consent_type) consent_type, version, granted, created_at
       FROM user_consents WHERE user_id = $1 ORDER BY consent_type, created_at DESC`,
      [id]
    ),
    query(
      `SELECT id, user_agent, ip_address, created_at, last_used_at, expires_at FROM user_sessions
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW() ORDER BY last_used_at DESC`,
      [id]
    ),
    query(
      `SELECT template_key, COUNT(*)::int AS n, MAX(created_at) AS last_at FROM notifications
       WHERE user_id = $1 AND status = 'skipped' AND skip_reason = 'preference_off' GROUP BY template_key`,
      [id]
    ),
  ]);
  // Accounts made before preferences existed use the defaults until they save their own.
  const p = prefs.rows[0];
  const preferences = {
    languageCode: p?.language_code ?? "en",
    languageName: p?.language_name ?? null,
    languageNativeName: p?.language_native_name ?? null,
    timezone: p?.timezone ?? "UTC",
    captionsEnabled: p?.captions_enabled ?? false,
    emailCourseUpdates: p?.email_course_updates ?? true,
    emailAssessmentReminders: p?.email_assessment_reminders ?? true,
    emailCertificationNotices: p?.email_certification_notices ?? true,
    emailNewCourses: p?.email_new_courses ?? false,
    emailLearningProgress: p?.email_learning_progress ?? false,
    emailNotifications: p?.email_notifications ?? true,
    updatedAt: p?.updated_at ?? null,
    saved: Boolean(p),
  };
  // Per setting: the emails it controls and how many were not sent because it was off.
  const emailSettings = Object.fromEntries(
    EMAIL_SETTINGS.map(([key, column]) => [
      key,
      {
        enabled: preferences[key],
        emails: Object.values(TEMPLATES).filter((t) => t.preference === column).map((t) => t.name),
        skipped: 0,
        lastSkippedAt: null,
      },
    ])
  );
  for (const row of skipped.rows) {
    const setting = EMAIL_SETTINGS.find(([, column]) => column === TEMPLATES[row.template_key]?.preference);
    if (!setting) continue;
    const slot = emailSettings[setting[0]];
    slot.skipped += row.n;
    if (!slot.lastSkippedAt || row.last_at > slot.lastSkippedAt) slot.lastSkippedAt = row.last_at;
  }
  return {
    preferences,
    emailSettings,
    consents: {
      current: { terms: env.TERMS_VERSION, privacyPolicy: env.PRIVACY_POLICY_VERSION },
      items: consents.rows.map((r) => ({ type: r.consent_type, version: r.version, granted: r.granted, updatedAt: r.created_at })),
    },
    sessions: sessions.rows.map((s) => ({
      id: s.id,
      userAgent: s.user_agent,
      ipAddress: s.ip_address,
      createdAt: s.created_at,
      lastUsedAt: s.last_used_at,
      expiresAt: s.expires_at,
    })),
  };
}

/** Creates an account and emails an invitation link to set a password. */
async function inviteUser(actor, input, ctx) {
  const user = await withTransaction(async (db) => {
    await assertRoleExists(db, input.role);
    await assertCanManage(actor, input.role);
    if (await findUserByEmail(db, input.email)) {
      throw conflict("EMAIL_TAKEN", "An account with this email already exists");
    }
    const { rows } = await db.query(
      `INSERT INTO users (role_id, email, first_name, last_name, phone, status, created_by)
       SELECT id, $1, $2, $3, $4, 'pending', $6 FROM roles WHERE name = $5
       RETURNING id`,
      [input.email, input.firstName, input.lastName, input.phone || null, input.role, actor.id]
    );
    if (!rows[0]) throw badRequest("INVALID_ROLE", "Unknown role");
    const id = rows[0].id;
    await db.query("INSERT INTO user_preferences (user_id) VALUES ($1)", [id]);
    const created = await findUserById(db, id);
    created.inviteToken = await issueUserToken(db, id, "invitation");
    await audit(db, { actor, action: "user.invited", entityType: "user", entityId: id, after: snapshot(created), ctx });
    return created;
  });
  await emails.invitation(user, user.inviteToken);
  return toPublicUser(user);
}

async function updateUser(actor, id, input, ctx) {
  return withTransaction(async (db) => {
    const before = await getUserOr404(db, id);
    await assertCanManage(actor, before.role);
    if (input.role !== undefined) {
      await assertRoleExists(db, input.role);
      await assertCanManage(actor, input.role);
      if (id === actor.id && input.role !== before.role) {
        throw badRequest("CANNOT_CHANGE_OWN_ROLE", "You cannot change your own role");
      }
    }

    const sets = [];
    const values = [id];
    const columns = { firstName: "first_name", lastName: "last_name", phone: "phone", country: "country_code", profession: "profession" };
    for (const [key, column] of Object.entries(columns)) {
      if (input[key] === undefined) continue;
      values.push(input[key] === "" ? null : input[key]);
      sets.push(`${column} = $${values.length}`);
    }
    // "Other" keeps its description; any other profession clears it.
    if (input.profession !== undefined || input.professionOther !== undefined) {
      const profession = input.profession ?? before.profession;
      values.push(profession === "other" ? (input.professionOther ?? before.profession_other) : null);
      sets.push(`profession_other = $${values.length}`);
    }
    if (input.role !== undefined) {
      values.push(input.role);
      sets.push(`role_id = (SELECT id FROM roles WHERE name = $${values.length})`);
    }
    if (sets.length) await db.query(`UPDATE users SET ${sets.join(", ")} WHERE id = $1`, values);

    const after = await findUserById(db, id);
    await audit(db, { actor, action: "user.updated", entityType: "user", entityId: id, before: snapshot(before), after: snapshot(after), ctx });
    return toPublicUser(after);
  });
}

async function setStatus(actor, id, status, ctx) {
  return withTransaction(async (db) => {
    const before = await getUserOr404(db, id);
    await assertCanManage(actor, before.role);
    if (id === actor.id) throw badRequest("CANNOT_CHANGE_OWN_STATUS", "You cannot change the status of your own account");
    if (before.anonymised_at) throw conflict("ANONYMISED", "This account was closed and its personal details removed");
    if (status === "active" && !before.password_hash) {
      throw conflict("INVITE_PENDING", "This user has not accepted their invitation yet");
    }
    if (before.status === status) return toPublicUser(before);

    // Activating an account whose email was never verified counts as an admin verifying it.
    await db.query(
      `UPDATE users SET status = $2::varchar,
         email_verified_at = CASE WHEN $2::varchar = 'active' THEN COALESCE(email_verified_at, NOW()) ELSE email_verified_at END
       WHERE id = $1`,
      [id, status]
    );
    if (status === "inactive") await revokeAllSessions(db, id, "account_deactivated");

    const after = await findUserById(db, id);
    await audit(db, {
      actor,
      action: status === "active" ? "user.activated" : "user.deactivated",
      entityType: "user",
      entityId: id,
      before: { status: before.status },
      after: { status },
      ctx,
    });
    return toPublicUser(after);
  });
}

async function resendInvite(actor, id, ctx) {
  const user = await withTransaction(async (db) => {
    const user = await getUserOr404(db, id);
    await assertCanManage(actor, user.role);
    if (user.password_hash || user.status !== "pending") {
      throw conflict("INVITE_ALREADY_ACCEPTED", "This user has already set up their account");
    }
    user.inviteToken = await issueUserToken(db, id, "invitation");
    await audit(db, { actor, action: "user.invitation_resent", entityType: "user", entityId: id, ctx });
    return user;
  });
  await emails.invitation(user, user.inviteToken);
}

/** Emails the user a password reset link. Admins never see or set passwords directly. */
async function sendPasswordReset(actor, id, ctx) {
  const user = await withTransaction(async (db) => {
    const user = await getUserOr404(db, id);
    await assertCanManage(actor, user.role);
    if (!user.password_hash) throw conflict("INVITE_PENDING", "This user has not accepted their invitation yet");
    if (user.status === "inactive") throw conflict("ACCOUNT_INACTIVE", "Activate the account first");
    user.resetToken = await issueUserToken(db, id, "password_reset");
    await audit(db, { actor, action: "user.password_reset_sent", entityType: "user", entityId: id, ctx });
    return user;
  });
  await emails.passwordReset(user, user.resetToken);
}

/** Signs the user out of every device, e.g. after a suspected account compromise. */
async function revokeSessions(actor, id, ctx) {
  await withTransaction(async (db) => {
    const user = await getUserOr404(db, id);
    await assertCanManage(actor, user.role);
    await revokeAllSessions(db, id, "revoked_by_admin");
    await audit(db, { actor, action: "user.sessions_revoked", entityType: "user", entityId: id, ctx });
  });
}

/** CSV of the users matching the list filters (at most 10,000 rows), with enrolment counts. */
async function exportUsers(actor, { sort, ...filters }, ctx) {
  const { whereSql, values } = buildUserFilters(filters);
  const { rows } = await query(
    `SELECT u.id, u.email, u.first_name, u.last_name, u.phone, u.country_code, u.profession, u.profession_other, u.status, r.name AS role,
       u.email_verified_at, u.last_login_at, u.created_at, up.language_code,
       (SELECT COUNT(*)::int FROM enrolments e WHERE e.user_id = u.id) AS enrolments,
       (SELECT COUNT(*)::int FROM enrolments e WHERE e.user_id = u.id AND e.completed_at IS NOT NULL) AS completed
     FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN user_preferences up ON up.user_id = u.id
     ${whereSql} ORDER BY ${USER_ORDER_SQL[sort]}, u.id LIMIT 10000`,
    values
  );
  await audit({ query }, { actor, action: "user.exported", entityType: "user", entityId: null, after: { filters, rows: rows.length }, ctx });
  const header = ["User ID", "First name", "Last name", "Email", "Phone", "Country", "Profession", "Role", "Status", "Email verified", "Language",
    "Enrolments", "Courses completed", "Last login", "Created at"];
  return toCsv([header, ...rows.map((u) => [u.id, u.first_name, u.last_name, u.email, u.phone, u.country_code,
    u.profession === "other" && u.profession_other ? `other: ${u.profession_other}` : u.profession, u.role, u.status,
    u.email_verified_at ? "yes" : "no", u.language_code, u.enrolments, u.completed, u.last_login_at, u.created_at])]);
}

module.exports = {
  exportUsers,
  listUsers,
  getUser,
  getUserSettings,
  inviteUser,
  updateUser,
  setStatus,
  resendInvite,
  sendPasswordReset,
  revokeSessions,
};
