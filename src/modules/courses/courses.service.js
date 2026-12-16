const { query, withTransaction } = require("../../config/db");
const env = require("../../config/env");
const { paginated } = require("../../lib/http");
const { AppError, badRequest, conflict, notFound } = require("../../lib/errors");
const { loadDraft } = require("./draft");
const { catchUpCompletion } = require("../enrolments/completion");
const { buildSnapshot, snapshotAssetIds, hydrateSnapshot } = require("./snapshot");
const { scopeWhere } = require("../../lib/scope");
const notify = require("../notifications/notify");
const {
  assertLanguageActive,
  assertAsset,
  lockCourse,
  touch,
  auditCourse,
  courseDetail,
} = require("./common");

// ---------------------------------------------------------------------------
// Listing and reading
// ---------------------------------------------------------------------------

async function listCourses({ q, status, language, sort, page, pageSize, courseIds }) {
  const where = [];
  const values = [];
  scopeWhere(courseIds, "c.id", where, values);
  if (q) {
    values.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    const p = `$${values.length}`;
    where.push(`(c.slug ILIKE ${p} OR EXISTS (SELECT 1 FROM course_translations t WHERE t.course_id = c.id AND t.title ILIKE ${p}))`);
  }
  if (status) {
    values.push(status);
    where.push(`c.status = $${values.length}`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await query(`SELECT COUNT(*)::int AS n FROM courses c ${whereSql}`, values)).rows[0].n;

  values.push(language ?? null);
  const langParam = `$${values.length}::varchar`;
  const orderSql = {
    updated: "c.updated_at DESC",
    newest: "c.created_at DESC",
    title: "title ASC NULLS LAST",
  }[sort];
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `SELECT c.id, c.slug, c.status, c.fallback_language_code, c.access_duration_days,
       c.content_updated_at, c.first_published_at, c.archived_at, c.created_at, c.updated_at,
       COALESCE(
         (SELECT title FROM course_translations WHERE course_id = c.id AND language_code = COALESCE(${langParam}, c.fallback_language_code)),
         (SELECT title FROM course_translations WHERE course_id = c.id AND language_code = c.fallback_language_code)
       ) AS title,
       COALESCE((SELECT array_agg(language_code ORDER BY language_code) FROM course_translations WHERE course_id = c.id), '{}') AS languages,
       COALESCE((SELECT json_agg(json_build_object('languageCode', lv.language_code, 'versionNumber', v.version_number,
                   'publishedAt', v.published_at, 'hasUnpublishedChanges', c.content_updated_at > v.published_at)
                   ORDER BY lv.language_code)
                 FROM course_live_versions lv JOIN course_versions v ON v.id = lv.version_id WHERE lv.course_id = c.id), '[]') AS live_versions,
       (SELECT COUNT(*)::int FROM course_modules WHERE course_id = c.id) AS module_count,
       (SELECT COUNT(*)::int FROM lessons l JOIN course_modules m ON m.id = l.module_id WHERE m.course_id = c.id) AS lesson_count,
       COALESCE((SELECT json_agg(json_build_object('currency', currency, 'amountMinor', amount_minor) ORDER BY currency)
                 FROM course_prices WHERE course_id = c.id), '[]') AS prices
     FROM courses c ${whereSql}
     ORDER BY ${orderSql}, c.id
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(
    rows.map((r) => ({
      id: r.id,
      slug: r.slug,
      status: r.status,
      title: r.title,
      fallbackLanguageCode: r.fallback_language_code,
      languages: r.languages,
      liveVersions: r.live_versions,
      moduleCount: r.module_count,
      lessonCount: r.lesson_count,
      accessDurationDays: r.access_duration_days,
      prices: r.prices.map((p) => ({ currency: p.currency, amountMinor: Number(p.amountMinor) })),
      contentUpdatedAt: r.content_updated_at,
      firstPublishedAt: r.first_published_at,
      archivedAt: r.archived_at,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
    total,
    { page, pageSize }
  );
}

const getCourse = (id) => courseDetail({ query }, id);

// ---------------------------------------------------------------------------
// Course settings and translations
// ---------------------------------------------------------------------------

async function assertSlugFree(db, slug, exceptId = null) {
  const { rows } = await db.query("SELECT 1 FROM courses WHERE slug = $1 AND id IS DISTINCT FROM $2", [slug, exceptId]);
  if (rows[0]) {
    throw new AppError(409, "SLUG_TAKEN", "Another course already uses this URL slug", [
      { location: "body", field: "slug", message: "Already used by another course" },
    ]);
  }
}

async function createCourse(actor, input, ctx) {
  return withTransaction(async (db) => {
    const fallback =
      input.fallbackLanguageCode ?? (await db.query("SELECT code FROM languages WHERE is_default")).rows[0]?.code;
    if (!fallback) throw badRequest("NO_DEFAULT_LANGUAGE", "Set a default platform language first");
    await assertLanguageActive(db, fallback, "fallbackLanguageCode");
    await assertSlugFree(db, input.slug);

    const { rows } = await db.query(
      `INSERT INTO courses (slug, fallback_language_code, access_duration_days, created_by)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [input.slug, fallback, input.accessDurationDays ?? null, actor.id]
    );
    const id = rows[0].id;
    await db.query(
      `INSERT INTO course_translations (course_id, language_code, title, summary, description)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, fallback, input.title, input.summary ?? null, input.description ?? null]
    );
    await auditCourse(db, actor, "course.created", id, {
      after: { slug: input.slug, fallbackLanguageCode: fallback, title: input.title, accessDurationDays: input.accessDurationDays ?? null },
      ctx,
    });
    return courseDetail(db, id);
  });
}

async function updateCourse(actor, id, input, ctx) {
  return withTransaction(async (db) => {
    const before = await lockCourse(db, id);
    if (input.slug !== undefined) await assertSlugFree(db, input.slug, id);
    if (input.fallbackLanguageCode !== undefined) {
      await assertLanguageActive(db, input.fallbackLanguageCode, "fallbackLanguageCode");
      const has = await db.query("SELECT 1 FROM course_translations WHERE course_id = $1 AND language_code = $2", [
        id, input.fallbackLanguageCode,
      ]);
      if (!has.rows[0]) {
        throw badRequest("FALLBACK_NEEDS_TRANSLATION", "Add the course title in that language before making it the fallback");
      }
    }
    if (input.coverImageId) await assertAsset(db, input.coverImageId, ["image"], "coverImageId");

    const columns = {
      slug: "slug",
      fallbackLanguageCode: "fallback_language_code",
      accessDurationDays: "access_duration_days",
      coverImageId: "cover_image_id",
    };
    const sets = [];
    const values = [id];
    for (const [key, column] of Object.entries(columns)) {
      if (input[key] === undefined) continue;
      values.push(input[key]);
      sets.push(`${column} = $${values.length}`);
    }
    if (sets.length) {
      await db.query(`UPDATE courses SET ${sets.join(", ")}, content_updated_at = NOW() WHERE id = $1`, values);
    }
    const pick = (c) => ({
      slug: c.slug,
      fallbackLanguageCode: c.fallback_language_code,
      accessDurationDays: c.access_duration_days,
      coverImageId: c.cover_image_id,
    });
    const after = (await db.query("SELECT * FROM courses WHERE id = $1", [id])).rows[0];
    await auditCourse(db, actor, "course.updated", id, { before: pick(before), after: pick(after), ctx });
    return courseDetail(db, id);
  });
}

async function saveCourseTranslation(actor, id, languageCode, input, ctx) {
  return withTransaction(async (db) => {
    await lockCourse(db, id);
    await assertLanguageActive(db, languageCode);
    const before = (
      await db.query("SELECT title, summary, description FROM course_translations WHERE course_id = $1 AND language_code = $2", [id, languageCode])
    ).rows[0];
    await db.query(
      `INSERT INTO course_translations (course_id, language_code, title, summary, description)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (course_id, language_code) DO UPDATE
         SET title = EXCLUDED.title, summary = EXCLUDED.summary, description = EXCLUDED.description`,
      [id, languageCode, input.title, input.summary ?? null, input.description ?? null]
    );
    await touch(db, id);
    await auditCourse(db, actor, "course.translation_saved", id, {
      before: before ? { languageCode, ...before } : null,
      after: { languageCode, title: input.title, summary: input.summary ?? null, description: input.description ?? null },
      ctx,
    });
    return courseDetail(db, id);
  });
}

/** Removes a language from the course draft: course, module and lesson text in that language. */
async function removeCourseLanguage(actor, id, languageCode, ctx) {
  return withTransaction(async (db) => {
    const course = await lockCourse(db, id);
    if (course.fallback_language_code === languageCode) {
      throw badRequest("CANNOT_REMOVE_FALLBACK", "The fallback language cannot be removed. Choose another fallback first.");
    }
    const counts = {};
    counts.course = (await db.query("DELETE FROM course_translations WHERE course_id = $1 AND language_code = $2", [id, languageCode])).rowCount;
    counts.modules = (
      await db.query(
        `DELETE FROM module_translations t USING course_modules m
         WHERE m.id = t.module_id AND m.course_id = $1 AND t.language_code = $2`,
        [id, languageCode]
      )
    ).rowCount;
    counts.lessons = (
      await db.query(
        `DELETE FROM lesson_translations t USING lessons l, course_modules m
         WHERE l.id = t.lesson_id AND m.id = l.module_id AND m.course_id = $1 AND t.language_code = $2`,
        [id, languageCode]
      )
    ).rowCount;
    if (!counts.course && !counts.modules && !counts.lessons) throw notFound("This course has no content in that language");
    await touch(db, id);
    await auditCourse(db, actor, "course.language_removed", id, { before: { languageCode, removed: counts }, ctx });
    return courseDetail(db, id);
  });
}

async function setPrices(actor, id, prices, ctx) {
  const unsupported = prices.filter((p) => !env.supportedCurrencies.includes(p.currency));
  if (unsupported.length) {
    throw badRequest(
      "UNSUPPORTED_CURRENCY",
      `Supported currencies: ${env.supportedCurrencies.join(", ")}`,
      unsupported.map((p) => ({ location: "body", field: "prices", message: `${p.currency} is not supported` }))
    );
  }
  if (new Set(prices.map((p) => p.currency)).size !== prices.length) {
    throw badRequest("DUPLICATE_CURRENCY", "Each currency can only have one price");
  }
  return withTransaction(async (db) => {
    await lockCourse(db, id);
    const before = (await db.query("SELECT currency, amount_minor FROM course_prices WHERE course_id = $1 ORDER BY currency", [id])).rows;
    await db.query("DELETE FROM course_prices WHERE course_id = $1", [id]);
    for (const p of prices) {
      await db.query("INSERT INTO course_prices (course_id, currency, amount_minor) VALUES ($1, $2, $3)", [id, p.currency, p.amountMinor]);
    }
    await auditCourse(db, actor, "course.prices_changed", id, {
      before: { prices: before.map((p) => ({ currency: p.currency, amountMinor: Number(p.amount_minor) })) },
      after: { prices },
      ctx,
    });
    return courseDetail(db, id);
  });
}

/** Copies the draft (all languages, structure, media links and prices) into a new draft course. */
async function duplicateCourse(actor, id, { slug }, ctx) {
  return withTransaction(async (db) => {
    const draft = await loadDraft(db, id);
    await assertSlugFree(db, slug);
    const { rows } = await db.query(
      `INSERT INTO courses (slug, fallback_language_code, access_duration_days, cover_image_id, created_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [slug, draft.fallbackLanguageCode, draft.accessDurationDays, draft.coverImage?.id ?? null, actor.id]
    );
    const copyId = rows[0].id;
    for (const [lang, t] of Object.entries(draft.translations)) {
      await db.query(
        "INSERT INTO course_translations (course_id, language_code, title, summary, description) VALUES ($1, $2, $3, $4, $5)",
        [copyId, lang, `${t.title} (copy)`.slice(0, 200), t.summary, t.description]
      );
    }
    for (const p of draft.prices) {
      await db.query("INSERT INTO course_prices (course_id, currency, amount_minor) VALUES ($1, $2, $3)", [copyId, p.currency, p.amountMinor]);
    }
    for (const m of draft.modules) {
      const mod = await db.query("INSERT INTO course_modules (course_id, position) VALUES ($1, $2) RETURNING id", [copyId, m.position]);
      const moduleId = mod.rows[0].id;
      for (const [lang, t] of Object.entries(m.translations)) {
        await db.query("INSERT INTO module_translations (module_id, language_code, title, description) VALUES ($1, $2, $3, $4)", [
          moduleId, lang, t.title, t.description,
        ]);
      }
      for (const l of m.lessons) {
        const les = await db.query(
          "INSERT INTO lessons (module_id, type, position, estimated_minutes) VALUES ($1, $2, $3, $4) RETURNING id",
          [moduleId, l.type, l.position, l.estimatedMinutes]
        );
        const lessonId = les.rows[0].id;
        for (const [lang, t] of Object.entries(l.translations)) {
          await db.query(
            `INSERT INTO lesson_translations (lesson_id, language_code, title, summary, body, video_id, document_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [lessonId, lang, t.title, t.summary, t.body, t.video?.id ?? null, t.document?.id ?? null]
          );
          for (const [i, r] of t.resources.entries()) {
            await db.query(
              `INSERT INTO lesson_resources (lesson_id, language_code, asset_id, title, downloadable, position)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [lessonId, lang, r.asset.id, r.title, r.downloadable, i + 1]
            );
          }
          for (const c of t.captions) {
            await db.query(
              "INSERT INTO lesson_captions (lesson_id, language_code, caption_language_code, asset_id) VALUES ($1, $2, $3, $4)",
              [lessonId, lang, c.languageCode, c.asset.id]
            );
          }
        }
      }
    }
    await auditCourse(db, actor, "course.duplicated", copyId, { after: { sourceCourseId: id, slug }, ctx });
    return courseDetail(db, copyId);
  });
}

async function archiveCourse(actor, id, ctx) {
  return withTransaction(async (db) => {
    const course = await lockCourse(db, id);
    if (course.status === "archived") throw conflict("ALREADY_ARCHIVED", "This course is already archived");
    await db.query("UPDATE courses SET status = 'archived', archived_at = NOW() WHERE id = $1", [id]);
    await auditCourse(db, actor, "course.archived", id, { before: { status: course.status }, after: { status: "archived" }, ctx });
    return courseDetail(db, id);
  });
}

async function restoreCourse(actor, id, ctx) {
  return withTransaction(async (db) => {
    const course = await lockCourse(db, id);
    if (course.status !== "archived") throw conflict("NOT_ARCHIVED", "This course is not archived");
    const live = await db.query("SELECT 1 FROM course_live_versions WHERE course_id = $1 LIMIT 1", [id]);
    const status = live.rows[0] ? "published" : "draft";
    await db.query("UPDATE courses SET status = $2, archived_at = NULL WHERE id = $1", [id, status]);
    await auditCourse(db, actor, "course.restored", id, { before: { status: "archived" }, after: { status }, ctx });
    return courseDetail(db, id);
  });
}

/** Only courses that were never published can be deleted; published ones are archived. */
async function deleteCourse(actor, id, ctx) {
  await withTransaction(async (db) => {
    const course = await lockCourse(db, id);
    const versions = await db.query("SELECT 1 FROM course_versions WHERE course_id = $1 LIMIT 1", [id]);
    if (versions.rows[0]) {
      throw conflict("COURSE_HAS_VERSIONS", "This course has been published, so its history must be kept. Archive it instead.");
    }
    const title = (await db.query("SELECT title FROM course_translations WHERE course_id = $1 AND language_code = $2", [
      id, course.fallback_language_code,
    ])).rows[0]?.title;
    await db.query("DELETE FROM courses WHERE id = $1", [id]);
    await auditCourse(db, actor, "course.deleted", id, { before: { slug: course.slug, title }, ctx });
  });
}

// ---------------------------------------------------------------------------
// Preview, publishing and versions
// ---------------------------------------------------------------------------

async function liveSnapshot(db, courseId, languageCode) {
  const { rows } = await db.query(
    `SELECT v.id, v.version_number, v.published_at, v.snapshot FROM course_live_versions lv
     JOIN course_versions v ON v.id = lv.version_id WHERE lv.course_id = $1 AND lv.language_code = $2`,
    [courseId, languageCode]
  );
  return rows[0] ?? null;
}

/** What students would see in `languageCode` if the draft were published now. */
async function previewCourse(id, languageCode) {
  const db = { query };
  const draft = await loadDraft(db, id);
  const fallback =
    languageCode === draft.fallbackLanguageCode ? null : (await liveSnapshot(db, id, draft.fallbackLanguageCode))?.snapshot ?? null;
  const { snapshot, errors, warnings } = buildSnapshot(draft, languageCode, fallback);
  return { canPublish: errors.length === 0, errors, warnings, snapshot: hydrateSnapshot(snapshot) };
}

/**
 * Publishes the draft in the given languages as new immutable versions. All or nothing:
 * if any language has errors, nothing is published and every problem is returned.
 */
async function publishCourse(actor, id, { languages, changeNote }, ctx) {
  return withTransaction(async (db) => {
    const draft = await loadDraft(db, id, { forUpdate: true });
    if (draft.status === "archived") throw conflict("COURSE_ARCHIVED", "Restore the course before publishing it");

    const langs = [...new Set(languages)];
    for (const lang of langs) await assertLanguageActive(db, lang, "languages");
    // The fallback language goes first so the others can fall back to its new version.
    langs.sort((a, b) => (a === draft.fallbackLanguageCode ? -1 : b === draft.fallbackLanguageCode ? 1 : 0));

    const built = {};
    const problems = {};
    for (const lang of langs) {
      let fallback = null;
      if (lang !== draft.fallbackLanguageCode) {
        fallback = built[draft.fallbackLanguageCode]?.snapshot ?? (await liveSnapshot(db, id, draft.fallbackLanguageCode))?.snapshot ?? null;
      }
      built[lang] = buildSnapshot(draft, lang, fallback);
      if (built[lang].errors.length) problems[lang] = { errors: built[lang].errors, warnings: built[lang].warnings };
    }
    if (Object.keys(problems).length) {
      throw new AppError(422, "PUBLISH_BLOCKED", "Fix these problems before publishing", problems);
    }

    const versions = [];
    for (const lang of langs) {
      const { snapshot, warnings } = built[lang];
      const next = (
        await db.query(
          "SELECT COALESCE(MAX(version_number), 0) + 1 AS n FROM course_versions WHERE course_id = $1 AND language_code = $2",
          [id, lang]
        )
      ).rows[0].n;
      snapshot.versionNumber = next;
      const { rows } = await db.query(
        `INSERT INTO course_versions (course_id, language_code, version_number, snapshot, change_note, published_by)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, published_at`,
        [id, lang, next, JSON.stringify(snapshot), changeNote ?? null, actor.id]
      );
      const versionId = rows[0].id;
      for (const assetId of snapshotAssetIds(snapshot)) {
        await db.query("INSERT INTO course_version_assets (version_id, asset_id) VALUES ($1, $2)", [versionId, assetId]);
      }
      await db.query(
        `INSERT INTO course_live_versions (course_id, language_code, version_id) VALUES ($1, $2, $3)
         ON CONFLICT (course_id, language_code) DO UPDATE SET version_id = EXCLUDED.version_id, updated_at = NOW()`,
        [id, lang, versionId]
      );
      versions.push({ languageCode: lang, versionId, versionNumber: next, publishedAt: rows[0].published_at, warnings });
    }

    await db.query(
      "UPDATE courses SET status = 'published', first_published_at = COALESCE(first_published_at, NOW()) WHERE id = $1",
      [id]
    );
    // Lessons removed in this version may leave students with everything done.
    await catchUpCompletion(db, { courseId: id });
    // First time live: tell students who asked to hear about new courses.
    if (!draft.firstPublishedAt) await notify.newCoursePublished(db, id);
    await auditCourse(db, actor, "course.published", id, {
      before: { status: draft.status },
      after: {
        status: "published",
        changeNote: changeNote ?? null,
        versions: versions.map((v) => ({ languageCode: v.languageCode, versionNumber: v.versionNumber, versionId: v.versionId })),
      },
      ctx,
    });
    return { versions, course: await courseDetail(db, id) };
  });
}

/** Takes languages offline. Their versions stay in the history. */
async function unpublishCourse(actor, id, { languages }, ctx) {
  return withTransaction(async (db) => {
    const course = await lockCourse(db, id);
    const removed = (
      await db.query(
        "DELETE FROM course_live_versions WHERE course_id = $1 AND language_code = ANY($2::varchar[]) RETURNING language_code",
        [id, languages]
      )
    ).rows.map((r) => r.language_code);
    if (!removed.length) throw badRequest("NOT_PUBLISHED", "None of these languages are published");
    const remaining = await db.query("SELECT 1 FROM course_live_versions WHERE course_id = $1 LIMIT 1", [id]);
    if (!remaining.rows[0] && course.status === "published") {
      await db.query("UPDATE courses SET status = 'draft' WHERE id = $1", [id]);
    }
    await auditCourse(db, actor, "course.unpublished", id, { before: { status: course.status }, after: { unpublishedLanguages: removed }, ctx });
    return courseDetail(db, id);
  });
}

async function listVersions(id, languageCode) {
  const exists = await query("SELECT 1 FROM courses WHERE id = $1", [id]);
  if (!exists.rows[0]) throw notFound("Course not found");
  const { rows } = await query(
    `SELECT v.id, v.language_code, v.version_number, v.change_note, v.published_at,
       v.snapshot->'stats' AS stats, v.snapshot->>'title' AS title,
       u.id AS publisher_id, u.first_name || ' ' || u.last_name AS publisher_name,
       (lv.version_id IS NOT NULL) AS is_live
     FROM course_versions v
     LEFT JOIN users u ON u.id = v.published_by
     LEFT JOIN course_live_versions lv ON lv.version_id = v.id
     WHERE v.course_id = $1 AND ($2::varchar IS NULL OR v.language_code = $2)
     ORDER BY v.published_at DESC, v.language_code`,
    [id, languageCode ?? null]
  );
  return rows.map(toVersionSummary);
}

const toVersionSummary = (r) => ({
  id: r.id,
  languageCode: r.language_code,
  versionNumber: r.version_number,
  title: r.title,
  changeNote: r.change_note,
  stats: r.stats,
  isLive: r.is_live,
  publishedBy: r.publisher_id ? { id: r.publisher_id, name: r.publisher_name } : null,
  publishedAt: r.published_at,
});

async function getVersion(id, versionId) {
  const { rows } = await query(
    `SELECT v.*, v.snapshot->'stats' AS stats, v.snapshot->>'title' AS title,
       u.id AS publisher_id, u.first_name || ' ' || u.last_name AS publisher_name,
       (lv.version_id IS NOT NULL) AS is_live
     FROM course_versions v
     LEFT JOIN users u ON u.id = v.published_by
     LEFT JOIN course_live_versions lv ON lv.version_id = v.id
     WHERE v.id = $1 AND v.course_id = $2`,
    [versionId, id]
  );
  if (!rows[0]) throw notFound("Version not found");
  return { ...toVersionSummary(rows[0]), snapshot: hydrateSnapshot(rows[0].snapshot) };
}

/**
 * The published course a student sees: their language if it is live, otherwise the
 * course's fallback language. Returns null when neither is published.
 * (Used by the student portal from Phase 3; exposed to admins as "view as student".)
 */
async function resolveLiveCourse(id, preferredLanguage) {
  const db = { query };
  const course = (await query("SELECT fallback_language_code, status FROM courses WHERE id = $1", [id])).rows[0];
  if (!course) throw notFound("Course not found");
  const live =
    (preferredLanguage && (await liveSnapshot(db, id, preferredLanguage))) ||
    (await liveSnapshot(db, id, course.fallback_language_code));
  if (!live) return null;
  return {
    requestedLanguage: preferredLanguage ?? null,
    servedLanguage: live.snapshot.languageCode,
    versionId: live.id,
    versionNumber: live.version_number,
    publishedAt: live.published_at,
    courseStatus: course.status,
    snapshot: hydrateSnapshot(live.snapshot),
  };
}

module.exports = {
  listCourses,
  getCourse,
  createCourse,
  updateCourse,
  saveCourseTranslation,
  removeCourseLanguage,
  setPrices,
  duplicateCourse,
  archiveCourse,
  restoreCourse,
  deleteCourse,
  previewCourse,
  publishCourse,
  unpublishCourse,
  listVersions,
  getVersion,
  resolveLiveCourse,
};
