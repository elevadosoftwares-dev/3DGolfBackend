const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext } = require("../../lib/http");
const { languageCode } = require("../../lib/schemas");
const service = require("./apptexts.service");

const app = z.enum(service.APPS).default("student");

// Staff: /api/admin/app-texts. Reading needs courses.read (like the language list);
// saving needs languages.manage.
const adminRoutes = Router();

adminRoutes.get(
  "/",
  requirePermission("courses.read"),
  validate({ query: z.object({ app, language: languageCode }) }),
  async (req, res) => {
    const { app: appName, language } = req.valid.query;
    res.json(await service.listForAdmin(appName, language));
  }
);

adminRoutes.put(
  "/:language",
  requirePermission("languages.manage"),
  validate({
    params: z.object({ language: languageCode }),
    query: z.object({ app }),
    body: z.object({
      texts: z
        .record(z.string().max(1000), z.string().max(5000))
        .refine((t) => Object.keys(t).length >= 1 && Object.keys(t).length <= 2000, "Send between 1 and 2000 texts"),
    }),
  }),
  async (req, res) => {
    res.json(
      await service.saveTexts(req.valid.query.app, req.valid.params.language, req.valid.body.texts, {
        actor: req.user,
        ctx: requestContext(req),
      })
    );
  }
);

// Anyone: /api/public/app-texts/:language — what the app loads for its own text.
const publicRoutes = Router();

publicRoutes.get(
  "/:language",
  validate({ params: z.object({ language: languageCode }), query: z.object({ app }) }),
  async (req, res) => {
    res.set("Cache-Control", "public, max-age=60");
    res.json(await service.getPublicTexts(req.valid.query.app, req.valid.params.language));
  }
);

module.exports = { adminRoutes, publicRoutes };
