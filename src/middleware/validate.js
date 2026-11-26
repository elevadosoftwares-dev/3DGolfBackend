const { badRequest } = require("../lib/errors");

/**
 * Validates request parts against zod schemas and stores the parsed values in
 * req.valid.{body,query,params}. (Express 5 makes req.query read-only.)
 *
 *   router.post("/", validate({ body: schema }), handler)
 */
const validate = (schemas) => (req, res, next) => {
  req.valid = {};
  const issues = [];
  for (const part of ["params", "query", "body"]) {
    if (!schemas[part]) continue;
    const result = schemas[part].safeParse(req[part] ?? {});
    if (result.success) {
      req.valid[part] = result.data;
    } else {
      for (const issue of result.error.issues) {
        issues.push({ location: part, field: issue.path.join("."), message: issue.message });
      }
    }
  }
  if (issues.length) throw badRequest("VALIDATION_ERROR", "Invalid request", issues);
  next();
};

module.exports = validate;
