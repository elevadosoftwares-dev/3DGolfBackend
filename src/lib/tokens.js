const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const env = require("../config/env");

const randomToken = () => crypto.randomBytes(32).toString("base64url");
const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

/** Constant-time comparison of two hex digests. */
function safeEqualHex(a, b) {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function signAccessToken({ userId, sessionId, role }) {
  return jwt.sign({ sid: sessionId, role }, env.JWT_ACCESS_SECRET, {
    subject: userId,
    expiresIn: env.ACCESS_TOKEN_TTL_MINUTES * 60,
    algorithm: "HS256",
  });
}

const verifyAccessToken = (token) =>
  jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ["HS256"] });

module.exports = { randomToken, hashToken, safeEqualHex, signAccessToken, verifyAccessToken };
