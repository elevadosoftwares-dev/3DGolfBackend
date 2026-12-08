const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { isValidTimezone } = require("../../lib/locale");
const { dashboard } = require("./dashboard.service");

// Admin dashboard figures. Mounted at /api/admin/dashboard behind authenticate + staff.
// Every staff member may call it; each section is null without its permission.
const router = Router();

router.get(
  "/",
  validate({
    query: z.object({
      days: z.coerce.number().int().refine((d) => [7, 30, 90].includes(d), "Use 7, 30 or 90").default(30),
      tz: z.string().max(64).refine(isValidTimezone, "Unknown time zone").default("UTC"),
    }),
  }),
  async (req, res) => {
    res.json(await dashboard(req.user, { ...req.valid.query, courseIds: req.courseIds }));
  }
);

module.exports = router;
