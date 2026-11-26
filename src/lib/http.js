const { z } = require("zod");

/** IP address and user agent of the request, for sessions, consents and audit logs. */
const requestContext = (req) => ({ ip: req.ip, userAgent: req.get("user-agent")?.slice(0, 500) ?? null });

/** Query-string schema for paginated lists. */
const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

const paginated = (rows, total, { page, pageSize }) => ({
  data: rows,
  pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
});

module.exports = { requestContext, paginationSchema, paginated };
