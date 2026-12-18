const env = require("../../config/env");
const { query, withTransaction } = require("../../config/db");
const { hashPassword, verifyPassword } = require("../../lib/password");
const { issueUserToken } = require("../../lib/userTokens");
const { findUserById, findUserByEmail, toPublicUser } = require("../../lib/users");
const { isValidTimezone, isActiveLanguage } = require("../../lib/locale");
const { audit } = require("../../lib/audit");
const { badRequest, conflict, notFound } = require("../../lib/errors");
const { revokeAllSessions } = require("../auth/auth.service");
const { getRolePermissions } = require("../../middleware/authorize");
const emails = require("../../lib/emails");
const media = require("../media/media.service");

const toPreferences = (row) => ({
  languageCode: row.language_code,
  timezone: row.timezone,
  captionsEnabled: row.captions_enabled,
  emailCourseUpdates: row.email_course_updates,
  emailAssessmentReminders: row.email_assessment_reminders,
  emailCertificationNotices: row.email_certification_notices,
  emailNewCourses: row.email_new_courses,
  emailLearningProgress: row.email_learning_progress,
  emailNotifications: row.email_notifications,
});

async function getPreferencesRow(db, userId) {
  // Create defaults on first read for accounts made before preferences existed.
  await db.query("INSERT INTO user_preferences (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  const { rows } = await db.query("SELECT * FROM user_preferences WHERE user_id = $1", [userId]);
  return rows[0];
}

/** Permission keys the frontend uses to show or hide features. Admins get every key. */
async function permissionsFor(role) {
  if (role === "admin") {
    const { rows } = await query("SELECT key FROM permissions ORDER BY key");
    return rows.map((r) => r.key);
  }
  return [...(await getRolePermissions(role))].sort();
}

async function getMe(userId) {
  const user = await findUserById({ query }, userId);
  if (!user) throw notFound("User not found");
  const prefs = await getPreferencesRow({ query }, userId);
  return { ...toPublicUser(user), permissions: await permissionsFor(user.role), preferences: toPreferences(prefs) };
}

async function updateProfile(userId, input) {
  const fields = {
    first_name: input.firstName,
    last_name: input.lastName,
    phone: input.phone,
    country_code: input.country,
    profession: input.profession,
  };
  const sets = [];
  const values = [userId];
  for (const [column, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    values.push(value === "" ? null : value);
    sets.push(`${column} = $${values.length}`);
  }
  // "Other" keeps its description; any other profession clears it.
  if (input.profession !== undefined) {
    values.push(input.profession === "other" ? input.professionOther || null : null);
    sets.push(`profession_other = $${values.length}`);
  } else if (input.professionOther !== undefined) {
    if (!input.professionOther) {
      const { rows } = await query("SELECT profession FROM users WHERE id = $1", [userId]);
      if (rows[0]?.profession === "other") {
        throw badRequest("VALIDATION_ERROR", "Invalid request", [{ location: "body", field: "professionOther", message: "Tell us your profession" }]);
      }
    }
    values.push(input.professionOther || null);
    sets.push(`profession_other = CASE WHEN profession = 'other' THEN $${values.length} ELSE profession_other END`);
  }
  if (sets.length) await query(`UPDATE users SET ${sets.join(", ")} WHERE id = $1`, values);
  return getMe(userId);
}

/** Stores a new profile photo and deletes the previous one. */
async function setAvatar(user, file, ctx) {
  const asset = await media.createAsset(user, file, { expectedKind: "image", purpose: "avatar" }, ctx);
  let previous;
  try {
    previous = await withTransaction(async (db) => {
      const { rows } = await db.query("SELECT avatar_asset_id FROM users WHERE id = $1 FOR UPDATE", [user.id]);
      await db.query("UPDATE users SET avatar_asset_id = $2 WHERE id = $1", [user.id, asset.id]);
      await audit(db, { actor: user, action: "user.avatar_changed", entityType: "user", entityId: user.id, after: { avatarAssetId: asset.id }, ctx });
      return rows[0]?.avatar_asset_id ?? null;
    });
  } catch (err) {
    await media.purgeAsset(asset.id);
    throw err;
  }
  if (previous) await media.purgeAsset(previous);
  return getMe(user.id);
}

async function removeAvatar(user, ctx) {
  const previous = await withTransaction(async (db) => {
    const { rows } = await db.query("SELECT avatar_asset_id FROM users WHERE id = $1 FOR UPDATE", [user.id]);
    if (!rows[0]?.avatar_asset_id) return null;
    await db.query("UPDATE users SET avatar_asset_id = NULL WHERE id = $1", [user.id]);
    await audit(db, { actor: user, action: "user.avatar_removed", entityType: "user", entityId: user.id, ctx });
    return rows[0].avatar_asset_id;
  });
  if (previous) await media.purgeAsset(previous);
  return getMe(user.id);
}

async function changePassword(user, { currentPassword, newPassword }, ctx) {
  const row = await withTransaction(async (db) => {
    const current = await findUserById(db, user.id);
    if (!(await verifyPassword(currentPassword, current.password_hash))) {
      throw badRequest("INCORRECT_PASSWORD", "Current password is incorrect");
    }
    await db.query("UPDATE users SET password_hash = $2 WHERE id = $1", [user.id, await hashPassword(newPassword)]);
    // Stay signed in here; sign out everywhere else.
    await revokeAllSessions(db, user.id, "password_changed", { exceptSessionId: user.sessionId });
    await audit(db, { actor: user, action: "user.password_changed", entityType: "user", entityId: user.id, ctx });
    return current;
  });
  await emails.passwordChanged(row);
}

/** Sends a confirmation link to the new address; the email changes only when it is clicked. */
async function requestEmailChange(userId, { newEmail, password }) {
  const result = await withTransaction(async (db) => {
    const user = await findUserById(db, userId);
    if (!(await verifyPassword(password, user.password_hash))) {
      throw badRequest("INCORRECT_PASSWORD", "Password is incorrect");
    }
    if (newEmail === user.email.toLowerCase()) {
      throw badRequest("SAME_EMAIL", "This is already your email address");
    }
    if (await findUserByEmail(db, newEmail)) {
      throw conflict("EMAIL_TAKEN", "This email address is already in use");
    }
    return { user, token: await issueUserToken(db, userId, "email_change", { newEmail }) };
  });
  await emails.emailChange(result.user, newEmail, result.token);
}

async function getPreferences(userId) {
  return toPreferences(await getPreferencesRow({ query }, userId));
}

async function updatePreferences(userId, input) {
  if (input.languageCode !== undefined && !(await isActiveLanguage({ query }, input.languageCode))) {
    throw badRequest("INVALID_LANGUAGE", "This language is not available");
  }
  if (input.timezone !== undefined && !isValidTimezone(input.timezone)) {
    throw badRequest("INVALID_TIMEZONE", "Unknown time zone");
  }
  const columns = {
    languageCode: "language_code",
    timezone: "timezone",
    captionsEnabled: "captions_enabled",
    emailCourseUpdates: "email_course_updates",
    emailAssessmentReminders: "email_assessment_reminders",
    emailCertificationNotices: "email_certification_notices",
    emailNewCourses: "email_new_courses",
    emailLearningProgress: "email_learning_progress",
    emailNotifications: "email_notifications",
  };
  await getPreferencesRow({ query }, userId);
  const sets = [];
  const values = [userId];
  for (const [key, column] of Object.entries(columns)) {
    if (input[key] === undefined) continue;
    values.push(input[key]);
    sets.push(`${column} = $${values.length}`);
  }
  if (sets.length) await query(`UPDATE user_preferences SET ${sets.join(", ")} WHERE user_id = $1`, values);
  return getPreferences(userId);
}

async function listSessions(user) {
  const { rows } = await query(
    `SELECT id, user_agent, ip_address, created_at, last_used_at, expires_at
     FROM user_sessions
     WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
     ORDER BY last_used_at DESC`,
    [user.id]
  );
  return rows.map((s) => ({
    id: s.id,
    userAgent: s.user_agent,
    ipAddress: s.ip_address,
    createdAt: s.created_at,
    lastUsedAt: s.last_used_at,
    expiresAt: s.expires_at,
    current: s.id === user.sessionId,
  }));
}

async function revokeSession(user, sessionId) {
  const { rowCount } = await query(
    `UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = 'revoked_by_user'
     WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
    [sessionId, user.id]
  );
  if (!rowCount) throw notFound("Session not found");
}

async function revokeOtherSessions(user) {
  await revokeAllSessions({ query }, user.id, "revoked_by_user", { exceptSessionId: user.sessionId });
}

/** Current state of each consent type (latest record wins). */
async function getConsents(userId) {
  const { rows } = await query(
    `SELECT DISTINCT ON (consent_type) consent_type, version, granted, created_at
     FROM user_consents WHERE user_id = $1
     ORDER BY consent_type, created_at DESC`,
    [userId]
  );
  return {
    current: { terms: env.TERMS_VERSION, privacyPolicy: env.PRIVACY_POLICY_VERSION },
    consents: rows.map((r) => ({ type: r.consent_type, version: r.version, granted: r.granted, updatedAt: r.created_at })),
  };
}

/** Records a consent decision. Terms and privacy policy can only be accepted (at the current version). */
async function recordConsent(userId, { type, granted }, ctx) {
  if (type !== "marketing" && !granted) {
    throw badRequest(
      "CONSENT_REQUIRED",
      "The terms and privacy policy are required to use the platform. To close your account, contact support."
    );
  }
  const version = { terms: env.TERMS_VERSION, privacy_policy: env.PRIVACY_POLICY_VERSION, marketing: null }[type];
  await query(
    `INSERT INTO user_consents (user_id, consent_type, version, granted, ip_address, user_agent)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [userId, type, version, granted, ctx.ip, ctx.userAgent]
  );
  return getConsents(userId);
}

module.exports = {
  getMe,
  updateProfile,
  setAvatar,
  removeAvatar,
  changePassword,
  requestEmailChange,
  getPreferences,
  updatePreferences,
  listSessions,
  revokeSession,
  revokeOtherSessions,
  getConsents,
  recordConsent,
};
