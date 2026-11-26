/**
 * An error that is safe to send to the client. `code` is a stable machine-readable
 * string the frontends can switch on (e.g. SESSION_EXPIRED, EMAIL_NOT_VERIFIED).
 */
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const badRequest = (code, message, details) => new AppError(400, code, message, details);
const unauthorized = (code, message) => new AppError(401, code, message);
const forbidden = (code, message) => new AppError(403, code, message);
const notFound = (message = "Resource not found") => new AppError(404, "NOT_FOUND", message);
const conflict = (code, message) => new AppError(409, code, message);

module.exports = { AppError, badRequest, unauthorized, forbidden, notFound, conflict };
