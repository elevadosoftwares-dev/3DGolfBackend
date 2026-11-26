const { randomToken, hashToken } = require("./tokens");

const TTL_HOURS = { email_verification: 24, password_reset: 1, invitation: 24 * 7, email_change: 24 };

/** Creates a one-time token, invalidating earlier unused tokens of the same type. Returns the raw token. */
async function issueUserToken(db, userId, type, { newEmail = null } = {}) {
  await db.query(
    "UPDATE user_tokens SET used_at = NOW() WHERE user_id = $1 AND type = $2 AND used_at IS NULL",
    [userId, type]
  );
  const token = randomToken();
  await db.query(
    `INSERT INTO user_tokens (user_id, type, token_hash, new_email, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + make_interval(hours => $5))`,
    [userId, type, hashToken(token), newEmail, TTL_HOURS[type]]
  );
  return token;
}

/**
 * Marks a valid token as used and returns its row, or null if it is unknown,
 * expired or already used. The single UPDATE stops the same token being used twice concurrently.
 */
async function consumeUserToken(db, rawToken, type) {
  const { rows } = await db.query(
    `UPDATE user_tokens SET used_at = NOW()
     WHERE token_hash = $1 AND type = $2 AND used_at IS NULL AND expires_at > NOW()
     RETURNING user_id, new_email`,
    [hashToken(rawToken), type]
  );
  return rows[0] || null;
}

module.exports = { issueUserToken, consumeUserToken };
