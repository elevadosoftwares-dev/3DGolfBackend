const { rateLimit } = require("express-rate-limit");
const env = require("../config/env");

const limiter = (limit, windowMinutes) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: (req, res) =>
      res.status(429).json({
        error: { code: "RATE_LIMITED", message: "Too many requests. Please try again later." },
      }),
  });

// Login, registration and password endpoints: slows down password guessing and email spam.
// Counted per IP across all auth endpoints together.
const authLimiter = limiter(env.AUTH_RATE_LIMIT_MAX, 15);

// Public certificate checks: generous for people, but stops anyone trying number after number.
const verifyLimiter = limiter(60, 15);

module.exports = { authLimiter, verifyLimiter };
