// Content pages (privacy policy, terms, refund policy, custom pages) and FAQs.
// Missing translations fall back to the platform's default language on the public side.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { badRequest, conflict, notFound } = require("../../lib/errors");

async function assertLanguageActive(db, code) {
  const { rows } = await db.query("SELECT is_active FROM languages WHERE code = $1", [code]);
  if (!rows[0]?.is_active) throw badRequest("LANGUAGE_NOT_AVAILABLE", `Language "${code}" does not exist or is not active`);
}

const defaultLanguage = async (db) => (await db.query("SELECT code FROM languages WHERE is_default")).rows[0]?.code ?? null;

// ---------------------------------------------------------------------------
// Pages (admin)
// ---------------------------------------------------------------------------

const toTranslation = (t) => ({
  languageCode: t.language_code,
  draftTitle: t.draft_title,
  draftBody: t.draft_body,
  publishedTitle: t.published_title,
  publishedBody: t.published_body,
  publishedAt: t.published_at,
  isPublished: t.published_at !== null,
  hasUnpublishedChanges: t.draft_title !== t.published_title || t.draft_body !== t.published_body,
  updatedAt: t.updated_at,
});

async function getPageRow(db, slug, { lock = false } = {}) {
  const { rows } = await db.query(`SELECT * FROM cms_pages WHERE slug = $1 ${lock ? "FOR UPDATE" : ""}`, [slug]);
  if (!rows[0]) throw notFound("Page not found");
  return rows[0];
}

async function pageDetail(db, slug) {
  const page = await getPageRow(db, slug);
  const { rows } = await db.query("SELECT * FROM cms_page_translations WHERE page_id = $1 ORDER BY language_code", [page.id]);
  return {
    id: page.id,
    slug: page.slug,
    isSystem: page.is_system,
    translations: rows.map(toTranslation),
    createdAt: page.created_at,
    updatedAt: page.updated_at,
  };
}

async function listPages() {
  const { rows } = await query(
    `SELECT p.*, COALESCE(json_agg(json_build_object(
         'languageCode', t.language_code, 'draftTitle', t.draft_title, 'publishedAt', t.published_at,
         'hasUnpublishedChanges', (t.draft_title IS DISTINCT FROM t.published_title OR t.draft_body IS DISTINCT FROM t.published_body))
         ORDER BY t.language_code) FILTER (WHERE t.page_id IS NOT NULL), '[]') AS translations
     FROM cms_pages p LEFT JOIN cms_page_translations t ON t.page_id = p.id
     GROUP BY p.id ORDER BY p.is_system DESC, p.slug`
  );
  return rows.map((p) => ({
    id: p.id,
    slug: p.slug,
    isSystem: p.is_system,
    translations: p.translations.map((t) => ({ ...t, isPublished: t.publishedAt !== null })),
    updatedAt: p.updated_at,
  }));
}

const getPage = (slug) => pageDetail({ query }, slug);

const auditPage = (db, actor, action, page, extra, ctx) =>
  audit(db, { actor, action, entityType: "page", entityId: page.id, ...extra, ctx });

async function createPage(actor, { slug, languageCode, title, body }, ctx) {
  return withTransaction(async (db) => {
    await assertLanguageActive(db, languageCode);
    if ((await db.query("SELECT 1 FROM cms_pages WHERE slug = $1", [slug])).rows[0]) {
      throw conflict("SLUG_TAKEN", "A page with this slug already exists");
    }
    const { rows } = await db.query("INSERT INTO cms_pages (slug) VALUES ($1) RETURNING *", [slug]);
    await db.query(
      "INSERT INTO cms_page_translations (page_id, language_code, draft_title, draft_body) VALUES ($1, $2, $3, $4)",
      [rows[0].id, languageCode, title, body ?? ""]
    );
    await auditPage(db, actor, "page.created", rows[0], { after: { slug, languageCode, title } }, ctx);
    return pageDetail(db, slug);
  });
}

async function saveDraft(actor, slug, languageCode, { title, body }, ctx) {
  return withTransaction(async (db) => {
    const page = await getPageRow(db, slug, { lock: true });
    await assertLanguageActive(db, languageCode);
    const before = (
      await db.query("SELECT draft_title, draft_body FROM cms_page_translations WHERE page_id = $1 AND language_code = $2", [page.id, languageCode])
    ).rows[0];
    await db.query(
      `INSERT INTO cms_page_translations (page_id, language_code, draft_title, draft_body) VALUES ($1, $2, $3, $4)
       ON CONFLICT (page_id, language_code) DO UPDATE SET draft_title = EXCLUDED.draft_title, draft_body = EXCLUDED.draft_body`,
      [page.id, languageCode, title, body]
    );
    await auditPage(
      db, actor, "page.draft_saved", page,
      { before: before ? { languageCode, title: before.draft_title, body: before.draft_body } : null, after: { languageCode, title, body } },
      ctx
    );
    return pageDetail(db, slug);
  });
}

async function publishTranslation(actor, slug, languageCode, ctx) {
  return withTransaction(async (db) => {
    const page = await getPageRow(db, slug, { lock: true });
    const { rows } = await db.query(
      `UPDATE cms_page_translations SET published_title = draft_title, published_body = draft_body,
         published_at = NOW(), published_by = $3
       WHERE page_id = $1 AND language_code = $2 RETURNING draft_title, draft_body`,
      [page.id, languageCode, actor.id]
    );
    if (!rows[0]) throw notFound("This page has no content in that language");
    if (!rows[0].draft_body.trim()) throw badRequest("PAGE_EMPTY", "Add some content before publishing");
    await auditPage(db, actor, "page.published", page, { after: { languageCode, title: rows[0].draft_title, body: rows[0].draft_body } }, ctx);
    return pageDetail(db, slug);
  });
}

async function unpublishTranslation(actor, slug, languageCode, ctx) {
  return withTransaction(async (db) => {
    const page = await getPageRow(db, slug, { lock: true });
    const { rows } = await db.query(
      `UPDATE cms_page_translations SET published_title = NULL, published_body = NULL, published_at = NULL, published_by = NULL
       WHERE page_id = $1 AND language_code = $2 AND published_at IS NOT NULL RETURNING 1`,
      [page.id, languageCode]
    );
    if (!rows[0]) throw badRequest("NOT_PUBLISHED", "This translation is not published");
    await auditPage(db, actor, "page.unpublished", page, { after: { languageCode } }, ctx);
    return pageDetail(db, slug);
  });
}

async function deleteTranslation(actor, slug, languageCode, ctx) {
  return withTransaction(async (db) => {
    const page = await getPageRow(db, slug, { lock: true });
    const { rows } = await db.query(
      "DELETE FROM cms_page_translations WHERE page_id = $1 AND language_code = $2 RETURNING draft_title",
      [page.id, languageCode]
    );
    if (!rows[0]) throw notFound("This page has no content in that language");
    await auditPage(db, actor, "page.translation_deleted", page, { before: { languageCode, title: rows[0].draft_title } }, ctx);
    return pageDetail(db, slug);
  });
}

async function deletePage(actor, slug, ctx) {
  await withTransaction(async (db) => {
    const page = await getPageRow(db, slug, { lock: true });
    if (page.is_system) throw badRequest("SYSTEM_PAGE", "Legal and policy pages cannot be deleted");
    await db.query("DELETE FROM cms_pages WHERE id = $1", [page.id]);
    await auditPage(db, actor, "page.deleted", page, { before: { slug } }, ctx);
  });
}

// ---------------------------------------------------------------------------
// FAQs (admin)
// ---------------------------------------------------------------------------

async function faqRows(db, where = "", values = []) {
  const { rows } = await db.query(
    `SELECT f.*, COALESCE(json_object_agg(t.language_code, json_build_object('question', t.question, 'answer', t.answer))
         FILTER (WHERE t.faq_id IS NOT NULL), '{}') AS translations
     FROM faq_items f LEFT JOIN faq_item_translations t ON t.faq_id = f.id
     ${where} GROUP BY f.id ORDER BY f.position, f.created_at`,
    values
  );
  return rows.map((f) => ({
    id: f.id,
    category: f.category,
    position: f.position,
    isPublished: f.is_published,
    translations: f.translations,
    createdAt: f.created_at,
    updatedAt: f.updated_at,
  }));
}

const listFaqs = () => faqRows({ query });

async function getFaqRow(db, id) {
  const { rows } = await db.query("SELECT * FROM faq_items WHERE id = $1 FOR UPDATE", [id]);
  if (!rows[0]) throw notFound("FAQ not found");
  return rows[0];
}
const faqDetail = async (db, id) => (await faqRows(db, "WHERE f.id = $1", [id]))[0];
const auditFaq = (db, actor, action, id, extra, ctx) => audit(db, { actor, action, entityType: "faq", entityId: id, ...extra, ctx });

async function createFaq(actor, { category, isPublished, languageCode, question, answer }, ctx) {
  return withTransaction(async (db) => {
    await assertLanguageActive(db, languageCode);
    const position = (await db.query("SELECT COALESCE(MAX(position), 0) + 1 AS n FROM faq_items")).rows[0].n;
    const { rows } = await db.query(
      "INSERT INTO faq_items (category, position, is_published) VALUES ($1, $2, $3) RETURNING id",
      [category ?? null, position, isPublished]
    );
    const id = rows[0].id;
    await db.query("INSERT INTO faq_item_translations (faq_id, language_code, question, answer) VALUES ($1, $2, $3, $4)", [
      id, languageCode, question, answer,
    ]);
    await auditFaq(db, actor, "faq.created", id, { after: { category: category ?? null, isPublished, languageCode, question } }, ctx);
    return faqDetail(db, id);
  });
}

async function updateFaq(actor, id, input, ctx) {
  return withTransaction(async (db) => {
    const before = await getFaqRow(db, id);
    const category = input.category !== undefined ? input.category : before.category;
    const isPublished = input.isPublished ?? before.is_published;
    await db.query("UPDATE faq_items SET category = $2, is_published = $3 WHERE id = $1", [id, category, isPublished]);
    await auditFaq(
      db, actor, "faq.updated", id,
      { before: { category: before.category, isPublished: before.is_published }, after: { category, isPublished } },
      ctx
    );
    return faqDetail(db, id);
  });
}

async function saveFaqTranslation(actor, id, languageCode, { question, answer }, ctx) {
  return withTransaction(async (db) => {
    await getFaqRow(db, id);
    await assertLanguageActive(db, languageCode);
    const before = (await db.query("SELECT question, answer FROM faq_item_translations WHERE faq_id = $1 AND language_code = $2", [id, languageCode])).rows[0];
    await db.query(
      `INSERT INTO faq_item_translations (faq_id, language_code, question, answer) VALUES ($1, $2, $3, $4)
       ON CONFLICT (faq_id, language_code) DO UPDATE SET question = EXCLUDED.question, answer = EXCLUDED.answer`,
      [id, languageCode, question, answer]
    );
    await auditFaq(db, actor, "faq.translation_saved", id, { before: before ? { languageCode, ...before } : null, after: { languageCode, question, answer } }, ctx);
    return faqDetail(db, id);
  });
}

async function deleteFaqTranslation(actor, id, languageCode, ctx) {
  return withTransaction(async (db) => {
    await getFaqRow(db, id);
    const count = (await db.query("SELECT COUNT(*)::int AS n FROM faq_item_translations WHERE faq_id = $1", [id])).rows[0].n;
    const { rows } = await db.query("DELETE FROM faq_item_translations WHERE faq_id = $1 AND language_code = $2 RETURNING question", [id, languageCode]);
    if (!rows[0]) throw notFound("This FAQ has no text in that language");
    if (count === 1) throw badRequest("LAST_TRANSLATION", "An FAQ needs at least one language. Delete the FAQ instead.");
    await auditFaq(db, actor, "faq.translation_deleted", id, { before: { languageCode, question: rows[0].question } }, ctx);
    return faqDetail(db, id);
  });
}

async function deleteFaq(actor, id, ctx) {
  await withTransaction(async (db) => {
    await getFaqRow(db, id);
    const before = await faqDetail(db, id);
    await db.query("DELETE FROM faq_items WHERE id = $1", [id]);
    await auditFaq(db, actor, "faq.deleted", id, { before: { category: before.category, translations: before.translations } }, ctx);
  });
}

async function reorderFaqs(actor, faqIds, ctx) {
  return withTransaction(async (db) => {
    const { rows } = await db.query("SELECT id FROM faq_items FOR UPDATE");
    const current = new Set(rows.map((r) => r.id));
    if (new Set(faqIds).size !== faqIds.length || faqIds.length !== current.size || !faqIds.every((id) => current.has(id))) {
      throw badRequest("ORDER_MISMATCH", "Send every FAQ id exactly once");
    }
    await db.query(
      `UPDATE faq_items f SET position = o.position
       FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, position) WHERE f.id = o.id`,
      [faqIds]
    );
    await audit(db, { actor, action: "faq.reordered", entityType: "faq", entityId: null, after: { faqIds }, ctx });
    return faqRows(db);
  });
}

// ---------------------------------------------------------------------------
// Public
// ---------------------------------------------------------------------------

/** Published page in `language`, or in the default language when not translated. */
async function getPublicPage(slug, language) {
  const fallback = await defaultLanguage({ query });
  const { rows } = await query(
    `SELECT t.language_code, t.published_title, t.published_body, t.published_at
     FROM cms_pages p JOIN cms_page_translations t ON t.page_id = p.id
     WHERE p.slug = $1 AND t.published_at IS NOT NULL AND t.language_code IN ($2, $3)
     ORDER BY (t.language_code = $2) DESC LIMIT 1`,
    [slug, language ?? fallback, fallback]
  );
  if (!rows[0]) throw notFound("Page not found");
  const t = rows[0];
  return {
    slug,
    requestedLanguage: language ?? null,
    languageCode: t.language_code,
    title: t.published_title,
    body: t.published_body,
    publishedAt: t.published_at,
  };
}

/** Published FAQs, each in `language` or else the default language. */
async function getPublicFaqs(language) {
  const fallback = await defaultLanguage({ query });
  const { rows } = await query(
    `SELECT DISTINCT ON (f.id) f.id, f.category, f.position, t.language_code, t.question, t.answer
     FROM faq_items f JOIN faq_item_translations t ON t.faq_id = f.id
     WHERE f.is_published AND t.language_code IN ($1, $2)
     ORDER BY f.id, (t.language_code = $1) DESC`,
    [language ?? fallback, fallback]
  );
  return rows
    .sort((a, b) => a.position - b.position)
    .map((r) => ({ id: r.id, category: r.category, languageCode: r.language_code, question: r.question, answer: r.answer }));
}

module.exports = {
  listPages,
  getPage,
  createPage,
  saveDraft,
  publishTranslation,
  unpublishTranslation,
  deleteTranslation,
  deletePage,
  listFaqs,
  createFaq,
  updateFaq,
  saveFaqTranslation,
  deleteFaqTranslation,
  deleteFaq,
  reorderFaqs,
  getPublicPage,
  getPublicFaqs,
};
