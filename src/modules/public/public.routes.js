const { Router } = require("express");
const { z } = require("zod");
const { query } = require("../../config/db");
const validate = require("../../middleware/validate");
const cms = require("../cms/cms.service");
const { lang } = require("../cms/cms.routes");

// Endpoints that need no login. Mounted at /api/public.
// Later phases add the certificate verification page here.
const router = Router();

router.get("/languages", async (req, res) => {
  const { rows } = await query(
    `SELECT code, name, native_name AS "nativeName", is_default AS "isDefault"
     FROM languages WHERE is_active ORDER BY is_default DESC, name`
  );
  res.json(rows);
});

// Policy and content pages, e.g. /pages/privacy-policy?language=es
// Falls back to the default language when the page isn't published in the requested one.
router.get(
  "/pages/:slug",
  validate({ params: z.object({ slug: z.string().max(120) }), query: z.object({ language: lang.optional() }) }),
  async (req, res) => {
    res.set("Cache-Control", "public, max-age=300");
    res.json(await cms.getPublicPage(req.valid.params.slug, req.valid.query.language));
  }
);

router.get("/faqs", validate({ query: z.object({ language: lang.optional() }) }), async (req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json(await cms.getPublicFaqs(req.valid.query.language));
});

module.exports = router;
