const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext } = require("../../lib/http");
const f = require("../../lib/schemas");
const cms = require("./cms.service");

const lang = z.string().trim().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, "Invalid language code");
const slug = z
  .string()
  .trim()
  .toLowerCase()
  .max(120)
  .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use lowercase letters, numbers and single hyphens");
const title = z.string().trim().min(1, "Required").max(200);
const body = z.string().max(200_000);
const manage = requirePermission("pages.manage");
const ctx = requestContext;

// ---- Pages: mounted at /api/admin/pages ------------------------------------
const pages = Router();
pages.use(manage);
const slugParam = z.object({ slug });
const slugLang = z.object({ slug, lang });

pages.get("/", async (req, res) => res.json(await cms.listPages()));

pages.post(
  "/",
  validate({ body: z.object({ slug, languageCode: lang, title, body: body.optional() }) }),
  async (req, res) => res.status(201).json(await cms.createPage(req.user, req.valid.body, ctx(req)))
);

pages.get("/:slug", validate({ params: slugParam }), async (req, res) => res.json(await cms.getPage(req.valid.params.slug)));

pages.delete("/:slug", validate({ params: slugParam }), async (req, res) => {
  await cms.deletePage(req.user, req.valid.params.slug, ctx(req));
  res.status(204).end();
});

// Saves the draft only; students keep seeing the published copy until it is published.
pages.put(
  "/:slug/translations/:lang",
  validate({ params: slugLang, body: z.object({ title, body }).strict() }),
  async (req, res) => res.json(await cms.saveDraft(req.user, req.valid.params.slug, req.valid.params.lang, req.valid.body, ctx(req)))
);

pages.delete("/:slug/translations/:lang", validate({ params: slugLang }), async (req, res) =>
  res.json(await cms.deleteTranslation(req.user, req.valid.params.slug, req.valid.params.lang, ctx(req)))
);

pages.post("/:slug/translations/:lang/publish", validate({ params: slugLang }), async (req, res) =>
  res.json(await cms.publishTranslation(req.user, req.valid.params.slug, req.valid.params.lang, ctx(req)))
);

pages.post("/:slug/translations/:lang/unpublish", validate({ params: slugLang }), async (req, res) =>
  res.json(await cms.unpublishTranslation(req.user, req.valid.params.slug, req.valid.params.lang, ctx(req)))
);

// ---- FAQs: mounted at /api/admin/faqs --------------------------------------
const faqs = Router();
faqs.use(manage);
const question = z.string().trim().min(1, "Required").max(500);
const answer = z.string().trim().min(1, "Required").max(20_000);
const category = z.string().trim().max(100).nullable();
const idParam = z.object({ id: f.uuid });
const idLang = z.object({ id: f.uuid, lang });

faqs.get("/", async (req, res) => res.json(await cms.listFaqs()));

faqs.post(
  "/",
  validate({
    body: z.object({ category: category.optional(), isPublished: z.boolean().default(false), languageCode: lang, question, answer }),
  }),
  async (req, res) => res.status(201).json(await cms.createFaq(req.user, req.valid.body, ctx(req)))
);

faqs.put("/order", validate({ body: z.object({ faqIds: z.array(f.uuid).max(1000) }) }), async (req, res) =>
  res.json(await cms.reorderFaqs(req.user, req.valid.body.faqIds, ctx(req)))
);

faqs.patch(
  "/:id",
  validate({ params: idParam, body: z.object({ category, isPublished: z.boolean() }).partial().strict() }),
  async (req, res) => res.json(await cms.updateFaq(req.user, req.valid.params.id, req.valid.body, ctx(req)))
);

faqs.delete("/:id", validate({ params: idParam }), async (req, res) => {
  await cms.deleteFaq(req.user, req.valid.params.id, ctx(req));
  res.status(204).end();
});

faqs.put(
  "/:id/translations/:lang",
  validate({ params: idLang, body: z.object({ question, answer }).strict() }),
  async (req, res) => res.json(await cms.saveFaqTranslation(req.user, req.valid.params.id, req.valid.params.lang, req.valid.body, ctx(req)))
);

faqs.delete("/:id/translations/:lang", validate({ params: idLang }), async (req, res) =>
  res.json(await cms.deleteFaqTranslation(req.user, req.valid.params.id, req.valid.params.lang, ctx(req)))
);

module.exports = { pages, faqs, lang };
