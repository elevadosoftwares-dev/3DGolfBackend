const { Router } = require("express");
const { z } = require("zod");
const { query, withTransaction } = require("../../config/db");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { requestContext } = require("../../lib/http");
const { audit } = require("../../lib/audit");
const { badRequest, conflict, notFound } = require("../../lib/errors");
const status = require("./status.service");
const { seedAppTexts } = require("../apptexts/apptexts.service");

// Platform languages. Mounted at /api/admin/languages.
// The default language is what new users get and the usual course fallback.
const router = Router();

// e.g. en, es, pt-BR, zh-Hant
const code = z.string().trim().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/, "Use a language code like en, es or pt-BR");
const codeParam = validate({ params: z.object({ code }) });

const SELECT = `SELECT code, name, native_name AS "nativeName", is_active AS "isActive",
  is_default AS "isDefault", created_at AS "createdAt" FROM languages`;

async function getLanguage(db, langCode) {
  const { rows } = await db.query(`${SELECT} WHERE code = $1`, [langCode]);
  if (!rows[0]) throw notFound("Language not found");
  return rows[0];
}

router.get("/", requirePermission("courses.read"), async (req, res) => {
  const { rows } = await query(`${SELECT} ORDER BY is_default DESC, name`);
  res.json(rows);
});

// How much of the platform is translated into each language (Languages page).
router.get("/translation-status", requirePermission("courses.read"), async (req, res) => {
  res.json(await status.summary());
});

// One language: progress per area and what is still missing, with links to fix it.
router.get("/:code/translation-status", requirePermission("courses.read"), codeParam, async (req, res) => {
  res.json(await status.detail(req.valid.params.code));
});

router.post(
  "/",
  requirePermission("languages.manage"),
  validate({
    body: z.object({
      code,
      name: z.string().trim().min(1).max(100),
      nativeName: z.string().trim().min(1).max(100),
      isActive: z.boolean().default(true),
    }),
  }),
  async (req, res) => {
    const input = req.valid.body;
    const created = await withTransaction(async (db) => {
      const exists = await db.query("SELECT 1 FROM languages WHERE LOWER(code) = LOWER($1)", [input.code]);
      if (exists.rows[0]) throw conflict("LANGUAGE_EXISTS", "This language already exists");
      await db.query("INSERT INTO languages (code, name, native_name, is_active) VALUES ($1, $2, $3, $4)", [
        input.code, input.name, input.nativeName, input.isActive,
      ]);
      const language = await getLanguage(db, input.code);
      await audit(db, {
        actor: req.user, action: "language.created", entityType: "language", entityId: input.code,
        after: language, ctx: requestContext(req),
      });
      // Student app text shipped with the code for this language (e.g. Tamil) loads at once,
      // so nobody has to run the seed script. Existing translations are kept.
      await seedAppTexts(db);
      return language;
    });
    res.status(201).json(created);
  }
);

router.patch(
  "/:code",
  requirePermission("languages.manage"),
  validate({
    params: z.object({ code }),
    body: z
      .object({
        name: z.string().trim().min(1).max(100),
        nativeName: z.string().trim().min(1).max(100),
        isActive: z.boolean(),
      })
      .partial()
      .strict(),
  }),
  async (req, res) => {
    const { code: langCode } = req.valid.params;
    const input = req.valid.body;
    res.json(
      await withTransaction(async (db) => {
        const before = await getLanguage(db, langCode);
        if (input.isActive === false && before.isDefault) {
          throw badRequest("DEFAULT_LANGUAGE_REQUIRED", "The default language cannot be deactivated. Choose another default first.");
        }
        await db.query(
          `UPDATE languages SET name = COALESCE($2, name), native_name = COALESCE($3, native_name),
             is_active = COALESCE($4, is_active) WHERE code = $1`,
          [langCode, input.name ?? null, input.nativeName ?? null, input.isActive ?? null]
        );
        const after = await getLanguage(db, langCode);
        await audit(db, {
          actor: req.user, action: "language.updated", entityType: "language", entityId: langCode,
          before, after, ctx: requestContext(req),
        });
        return after;
      })
    );
  }
);

router.post("/:code/make-default", requirePermission("languages.manage"), codeParam, async (req, res) => {
  const { code: langCode } = req.valid.params;
  res.json(
    await withTransaction(async (db) => {
      const language = await getLanguage(db, langCode);
      if (!language.isActive) throw badRequest("LANGUAGE_INACTIVE", "Activate the language before making it the default");
      const previous = (await db.query("SELECT code FROM languages WHERE is_default")).rows[0]?.code ?? null;
      await db.query("UPDATE languages SET is_default = FALSE WHERE is_default AND code <> $1", [langCode]);
      await db.query("UPDATE languages SET is_default = TRUE WHERE code = $1", [langCode]);
      await audit(db, {
        actor: req.user, action: "language.default_changed", entityType: "language", entityId: langCode,
        before: { defaultLanguage: previous }, after: { defaultLanguage: langCode }, ctx: requestContext(req),
      });
      return getLanguage(db, langCode);
    })
  );
});

// Only languages nothing uses can be deleted; otherwise deactivate them.
router.delete("/:code", requirePermission("languages.manage"), codeParam, async (req, res) => {
  const { code: langCode } = req.valid.params;
  await withTransaction(async (db) => {
    const language = await getLanguage(db, langCode);
    if (language.isDefault) throw badRequest("DEFAULT_LANGUAGE_REQUIRED", "The default language cannot be deleted");
    try {
      await db.query("SAVEPOINT del");
      await db.query("DELETE FROM languages WHERE code = $1", [langCode]);
    } catch (err) {
      if (err.code !== "23001" && err.code !== "23503") throw err; // still referenced
      await db.query("ROLLBACK TO SAVEPOINT del");
      throw conflict("LANGUAGE_IN_USE", "This language is used by content or user preferences. Deactivate it instead.");
    }
    await audit(db, {
      actor: req.user, action: "language.deleted", entityType: "language", entityId: langCode,
      before: language, ctx: requestContext(req),
    });
  });
  res.status(204).end();
});

module.exports = router;
