const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { isValidTimezone } = require("../../lib/locale");
const { requestContext } = require("../../lib/http");
const { audit } = require("../../lib/audit");
const { query } = require("../../config/db");
const { toCsv, sendCsv } = require("../../lib/csv");
const { badRequest } = require("../../lib/errors");
const f = require("../../lib/schemas");
const { assertCourseFieldInScope } = require("../../lib/scope");
const { REPORTS, CSV } = require("./reports.service");

// Admin reports. Mounted at /api/admin/reports behind authenticate + staff + course scope.
const router = Router();
router.use(requirePermission("reports.read"));

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").refine((d) => !Number.isNaN(Date.parse(d)), "Invalid date");
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const MAX_DAYS = 3 * 366;

const querySchema = z
  .object({
    from: day.optional(),
    to: day.optional(),
    tz: z.string().max(64).refine(isValidTimezone, "Unknown time zone").default("UTC"),
    courseId: f.uuid.optional(),
    userId: f.uuid.optional(),
    groupBy: z.enum(["day", "week", "month"]).optional(),
    format: z.enum(["json", "csv"]).default("json"),
  })
  .transform((q) => {
    const to = q.to ?? today();
    const from = q.from ?? daysAgo(29);
    const span = (Date.parse(to) - Date.parse(from)) / 86400000;
    return { ...q, from, to, span, groupBy: q.groupBy ?? (span > 120 ? "month" : span > 31 ? "week" : "day") };
  });

router.get(
  "/:report",
  validate({ params: z.object({ report: z.enum(Object.keys(REPORTS)) }), query: querySchema }),
  async (req, res) => {
    const { report } = req.valid.params;
    const { format, span, ...opts } = req.valid.query;
    if (span < 0) throw badRequest("INVALID_RANGE", "The start date must be on or before the end date", [{ location: "query", field: "from", message: "Must be on or before the end date" }]);
    if (span > MAX_DAYS) throw badRequest("RANGE_TOO_LONG", "Choose a range of at most three years", [{ location: "query", field: "from", message: "At most three years" }]);
    if (opts.courseId) assertCourseFieldInScope(req, opts.courseId);

    const result = await REPORTS[report]({ ...opts, courseIds: req.courseIds }, req.user);
    const meta = { report, from: opts.from, to: opts.to, groupBy: opts.groupBy, courseId: opts.courseId ?? null, limitedToAssignedCourses: Boolean(req.courseIds) };

    if (format === "csv") {
      await audit({ query }, {
        actor: req.user, action: "report.exported", entityType: "report", entityId: report,
        after: { from: opts.from, to: opts.to, courseId: opts.courseId ?? null }, ctx: requestContext(req),
      });
      return sendCsv(res, `${report}-report-${opts.from}-to-${opts.to}.csv`, toCsv(CSV[report](result)));
    }
    res.json({ ...meta, ...result });
  }
);

module.exports = router;
