const env = require("../config/env");
const { AppError } = require("../lib/errors");

// All errors use one shape: { error: { code, message, details? } }

function notFoundHandler(req, res) {
  res.status(404).json({ error: { code: "ROUTE_NOT_FOUND", message: "Route not found" } });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, next) {
  if (err instanceof AppError) {
    return res.status(err.status).json({
      error: { code: err.code, message: err.message, ...(err.details && { details: err.details }) },
    });
  }

  // Malformed JSON body
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body is not valid JSON" } });
  }
  if (err.type === "entity.too.large") {
    return res.status(413).json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large" } });
  }

  // Postgres unique violation that slipped past an explicit check (e.g. a race)
  if (err.code === "23505") {
    return res.status(409).json({ error: { code: "CONFLICT", message: "This record already exists" } });
  }

  console.error(err);
  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: env.isProduction ? "Something went wrong" : err.message,
    },
  });
}

module.exports = { notFoundHandler, errorHandler };
