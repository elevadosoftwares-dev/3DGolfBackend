const env = require("../../config/env");
const { query, withTransaction } = require("../../config/db");
const { hashPassword, verifyPassword } = require("../../lib/password");
const { randomToken, hashToken, safeEqualHex, signAccessToken } = require("../../lib/tokens");
const { issueUserToken, consumeUserToken } = require("../../lib/userTokens");
const { findUserById, findUserByEmail, toPublicUser } = require("../../lib/users");
const { audit } = require("../../lib/audit");
const { isValidTimezone, isActiveLanguage } = require("../../lib/locale");
const { isStaffRole } = require("../../middleware/authorize");
const { badRequest, unauthorized, forbidden, conflict } = require("../../lib/errors");
const emails = require("../../lib/emails");

/** Students sign in to the app; every other role (custom roles too) to the admin panel. */
const canUsePortal = (portal, role) => (portal === "app" ? role === "student" : isStaffRole(role));

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

async function createSession(db, user, ctx) {
  const secret = randomToken();
  const { rows } = await db.query(
    `INSERT INTO user_sessions (user_id, refresh_token_hash, user_agent, ip_address, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + make_interval(days => $5))
     RETURNING id`,
    [user.id, hashToken(secret), ctx.userAgent, ctx.ip, env.REFRESH_TOKEN_TTL_DAYS]
  );
  return issueTokens(user, rows[0].id, secret);
}

function issueTokens(user, sessionId, secret) {
  return {
    accessToken: signAccessToken({ userId: user.id, sessionId, role: user.role }),
    refreshToken: `${sessionId}.${secret}`,
    expiresIn: env.ACCESS_TOKEN_TTL_MINUTES * 60,
  };
}

async function revokeAllSessions(db, userId, reason, { exceptSessionId = null } = {}) {
  await db.query(
    `UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = $2
     WHERE user_id = $1 AND revoked_at IS NULL AND ($3::uuid IS NULL OR id <> $3)`,
    [userId, reason, exceptSessionId]
  );
}

// ---------------------------------------------------------------------------
// Registration & verification (student portal only)
// ---------------------------------------------------------------------------

async function register(input, ctx) {
  const user = await withTransaction(async (db) => {
    if (await findUserByEmail(db, input.email)) {
      throw conflict("EMAIL_TAKEN", "An account with this email already exists");
    }
    const { rows } = await db.query(
      `INSERT INTO users (role_id, email, password_hash, first_name, last_name, status, country_code, profession, profession_other)
       SELECT id, $1, $2, $3, $4, 'pending', $5, $6, $7 FROM roles WHERE name = 'student'
       RETURNING id`,
      [
        input.email,
        await hashPassword(input.password),
        input.firstName,
        input.lastName,
        input.country,
        input.profession,
        input.profession === "other" ? input.professionOther : null,
      ]
    );
    const userId = rows[0].id;

    // Unknown language or time zone from the browser falls back to the defaults.
    const languageCode = input.languageCode && (await isActiveLanguage(db, input.languageCode)) ? input.languageCode : null;
    const timezone = input.timezone && isValidTimezone(input.timezone) ? input.timezone : null;
    await db.query(
      `INSERT INTO user_preferences (user_id, language_code, timezone)
       VALUES ($1, COALESCE($2, (SELECT code FROM languages WHERE is_default LIMIT 1), 'en'), COALESCE($3, 'UTC'))`,
      [userId, languageCode, timezone]
    );

    const consents = [
      ["terms", env.TERMS_VERSION, true],
      ["privacy_policy", env.PRIVACY_POLICY_VERSION, true],
      ["marketing", null, input.marketingConsent],
    ];
    for (const [type, version, granted] of consents) {
      await db.query(
        `INSERT INTO user_consents (user_id, consent_type, version, granted, ip_address, user_agent)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, type, version, granted, ctx.ip, ctx.userAgent]
      );
    }

    const created = await findUserById(db, userId);
    created.verificationToken = await issueUserToken(db, userId, "email_verification");
    return created;
  });

  await emails.verification(user, user.verificationToken);
  return toPublicUser(user);
}

async function verifyEmail(token) {
  await withTransaction(async (db) => {
    const row = await consumeUserToken(db, token, "email_verification");
    if (!row) throw badRequest("INVALID_TOKEN", "This link is invalid or has expired");
    await db.query(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()),
         status = CASE WHEN status = 'pending' THEN 'active' ELSE status END
       WHERE id = $1`,
      [row.user_id]
    );
  });
}

/** Always succeeds so the response does not reveal whether the email is registered. */
async function resendVerification(email) {
  const result = await withTransaction(async (db) => {
    const user = await findUserByEmail(db, email);
    if (!user || user.email_verified_at || !user.password_hash) return null;
    return { user, token: await issueUserToken(db, user.id, "email_verification") };
  });
  if (result) await emails.verification(result.user, result.token);
}

// ---------------------------------------------------------------------------
// Login, refresh, logout
// ---------------------------------------------------------------------------

async function login({ email, password }, portal, ctx) {
  const user = await findUserByEmail({ query }, email);
  const passwordOk = await verifyPassword(password, user?.password_hash);

  // Wrong portal is reported the same as a wrong password so roles are not revealed.
  if (!user || !passwordOk || !canUsePortal(portal, user.role)) {
    throw unauthorized("INVALID_CREDENTIALS", "Incorrect email or password");
  }
  if (!user.email_verified_at) {
    throw forbidden("EMAIL_NOT_VERIFIED", "Please verify your email address before logging in");
  }
  if (user.status !== "active") {
    throw forbidden("ACCOUNT_INACTIVE", "This account has been deactivated. Please contact support.");
  }

  const tokens = await withTransaction(async (db) => {
    await db.query("UPDATE users SET last_login_at = NOW() WHERE id = $1", [user.id]);
    return createSession(db, user, ctx);
  });
  return { ...tokens, user: toPublicUser(user) };
}

// The token replaced in the last few seconds is still accepted (see migration 013): a page
// reloaded mid-refresh never saved the new one. Anything older means the token was stolen.
const REFRESH_GRACE_MS = env.REFRESH_REUSE_GRACE_SECONDS * 1000;

/**
 * Exchanges a refresh token for a new access token and a new refresh token.
 * If an old (already rotated) refresh token is presented, the token has likely
 * been stolen, so the whole session is revoked, except for the token replaced within
 * the grace period, which is rotated again.
 */
async function refresh(refreshToken, ctx) {
  const [sessionId, secret] = refreshToken.split(".");
  if (!sessionId || !secret || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
    throw unauthorized("SESSION_EXPIRED", "Your session has ended. Please log in again.");
  }

  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT s.*, u.status FROM user_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = $1 FOR UPDATE OF s`,
      [sessionId]
    );
    const session = rows[0];
    if (!session || session.revoked_at || session.expires_at <= new Date()) {
      throw unauthorized("SESSION_EXPIRED", "Your session has ended. Please log in again.");
    }
    const presented = hashToken(secret);
    const inGrace =
      session.previous_refresh_token_hash &&
      session.refresh_rotated_at &&
      Date.now() - new Date(session.refresh_rotated_at).getTime() <= REFRESH_GRACE_MS &&
      safeEqualHex(session.previous_refresh_token_hash, presented);
    if (!safeEqualHex(session.refresh_token_hash, presented) && !inGrace) {
      await db.query(
        "UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = 'refresh_token_reuse' WHERE id = $1",
        [sessionId]
      );
      await audit(db, {
        actor: { id: session.user_id },
        action: "session.refresh_token_reuse",
        entityType: "session",
        entityId: sessionId,
        ctx,
      });
      // Commit the revocation, then reject.
      return null;
    }
    if (session.status !== "active") {
      throw forbidden("ACCOUNT_INACTIVE", "This account is not active");
    }

    const newSecret = randomToken();
    // A grace-period retry keeps the original "previous" token and its time, so the window
    // can't be stretched by retrying.
    await db.query(
      `UPDATE user_sessions SET refresh_token_hash = $2, last_used_at = NOW(), ip_address = $3, user_agent = $4,
         previous_refresh_token_hash = CASE WHEN $5 THEN previous_refresh_token_hash ELSE refresh_token_hash END,
         refresh_rotated_at = CASE WHEN $5 THEN refresh_rotated_at ELSE NOW() END
       WHERE id = $1`,
      [sessionId, hashToken(newSecret), ctx.ip, ctx.userAgent, Boolean(inGrace)]
    );
    const user = await findUserById(db, session.user_id);
    return issueTokens(user, sessionId, newSecret);
  }).then((tokens) => {
    if (!tokens) throw unauthorized("SESSION_EXPIRED", "Your session has ended. Please log in again.");
    return tokens;
  });
}

async function logout(sessionId) {
  await query(
    "UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = 'logout' WHERE id = $1 AND revoked_at IS NULL",
    [sessionId]
  );
}

// ---------------------------------------------------------------------------
// Passwords & invitations
// ---------------------------------------------------------------------------

/** Always succeeds so the response does not reveal whether the email is registered. */
async function forgotPassword(email, portal) {
  const result = await withTransaction(async (db) => {
    const user = await findUserByEmail(db, email);
    if (!user || user.status === "inactive" || !user.password_hash) return null;
    if (!canUsePortal(portal, user.role)) return null;
    return { user, token: await issueUserToken(db, user.id, "password_reset") };
  });
  if (result) await emails.passwordReset(result.user, result.token);
}

async function resetPassword({ token, password }, ctx) {
  const user = await withTransaction(async (db) => {
    const row = await consumeUserToken(db, token, "password_reset");
    if (!row) throw badRequest("INVALID_TOKEN", "This link is invalid or has expired");
    // The reset link proves the user owns the email, so it also counts as verification.
    await db.query(
      `UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, NOW()),
         status = CASE WHEN status = 'pending' THEN 'active' ELSE status END
       WHERE id = $1`,
      [row.user_id, await hashPassword(password)]
    );
    await revokeAllSessions(db, row.user_id, "password_reset");
    await audit(db, { actor: { id: row.user_id }, action: "user.password_reset", entityType: "user", entityId: row.user_id, ctx });
    return findUserById(db, row.user_id);
  });
  await emails.passwordChanged(user);
}

/** Invited admins, instructors or students set their first password. */
async function acceptInvite({ token, password }, ctx) {
  await withTransaction(async (db) => {
    const row = await consumeUserToken(db, token, "invitation");
    if (!row) throw badRequest("INVALID_TOKEN", "This invitation is invalid or has expired");
    const { rowCount } = await db.query(
      `UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, NOW()), status = 'active'
       WHERE id = $1 AND status = 'pending'`,
      [row.user_id, await hashPassword(password)]
    );
    if (!rowCount) throw badRequest("INVALID_TOKEN", "This invitation is no longer valid");
    await audit(db, { actor: { id: row.user_id }, action: "user.invitation_accepted", entityType: "user", entityId: row.user_id, ctx });
  });
}

async function confirmEmailChange(token, ctx) {
  const result = await withTransaction(async (db) => {
    const row = await consumeUserToken(db, token, "email_change");
    if (!row) throw badRequest("INVALID_TOKEN", "This link is invalid or has expired");
    const existing = await findUserByEmail(db, row.new_email);
    if (existing && existing.id !== row.user_id) {
      throw conflict("EMAIL_TAKEN", "This email address is already in use");
    }
    const before = await findUserById(db, row.user_id);
    await db.query("UPDATE users SET email = $2, email_verified_at = NOW() WHERE id = $1", [row.user_id, row.new_email]);
    await audit(db, {
      actor: { id: row.user_id, role: before.role },
      action: "user.email_changed",
      entityType: "user",
      entityId: row.user_id,
      before: { email: before.email },
      after: { email: row.new_email },
      ctx,
    });
    return { user: await findUserById(db, row.user_id), oldEmail: before.email };
  });
  await emails.emailChanged(result.user, result.oldEmail);
}

module.exports = {
  canUsePortal,
  revokeAllSessions,
  register,
  verifyEmail,
  resendVerification,
  login,
  refresh,
  logout,
  forgotPassword,
  resetPassword,
  acceptInvite,
  confirmEmailChange,
};
