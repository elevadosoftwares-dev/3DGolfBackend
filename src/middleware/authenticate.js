const jwt = require("jsonwebtoken");
const { query } = require("../config/db");
const { verifyAccessToken } = require("../lib/tokens");
const { unauthorized, forbidden } = require("../lib/errors");

/**
 * Requires a valid `Authorization: Bearer <access token>` header.
 * The session is checked in the database on every request, so logging out,
 * revoking a session or deactivating an account takes effect immediately.
 * Sets req.user = { id, role, sessionId }.
 *
 * Error codes for the frontends:
 *   TOKEN_EXPIRED    -> call /auth/refresh and retry
 *   SESSION_EXPIRED  -> session ended (logout, revoked, expired); send to login
 *   ACCOUNT_INACTIVE -> account deactivated by an admin
 */
async function authenticate(req, res, next) {
  const header = req.get("authorization") || "";
  const [scheme, token] = header.split(" ");
  if (scheme !== "Bearer" || !token) {
    throw unauthorized("UNAUTHENTICATED", "Authentication required");
  }

  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch (err) {
    if (err instanceof jwt.TokenExpiredError) {
      throw unauthorized("TOKEN_EXPIRED", "Access token has expired");
    }
    throw unauthorized("INVALID_TOKEN", "Invalid access token");
  }

  const { rows } = await query(
    `SELECT s.revoked_at, s.expires_at, u.status, r.name AS role
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     JOIN roles r ON r.id = u.role_id
     WHERE s.id = $1 AND s.user_id = $2`,
    [payload.sid, payload.sub]
  );
  const session = rows[0];
  if (!session || session.revoked_at || session.expires_at <= new Date()) {
    throw unauthorized("SESSION_EXPIRED", "Your session has ended. Please log in again.");
  }
  if (session.status !== "active") {
    throw forbidden("ACCOUNT_INACTIVE", "This account is not active");
  }

  // Role comes from the database, not the token, so role changes apply immediately.
  req.user = { id: payload.sub, role: session.role, sessionId: payload.sid };
  next();
}

module.exports = authenticate;
