// Loads a course's editable draft (all languages) as one tree. Used by the admin
// course editor, by preview/publish to build snapshots, and by duplicate.
const { signedMediaUrl } = require("../../lib/mediaUrls");
const { notFound } = require("../../lib/errors");

/** Small asset reference stored in snapshots and shown in the editor. */
const assetRef = (a) =>
  a && { id: a.id, kind: a.kind, title: a.title, originalName: a.original_name, mimeType: a.mime_type, sizeBytes: Number(a.size_bytes) };

/**
 * Adds a fresh signed link to an asset reference. With `sessionId`, the view link is
 * short-lived and works only while that login session lasts (student lesson media).
 */
function withUrl(ref, { download = false, sessionId } = {}) {
  if (!ref) return null;
  const view = signedMediaUrl(ref.id, { sessionId });
  const result = { ...ref, url: view.url, urlExpiresAt: view.expiresAt };
  if (download) result.downloadUrl = signedMediaUrl(ref.id, { download: true }).url;
  return result;
}

const byKey = (rows, keyFn) => {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
};

/**
 * @param {{ query: Function }} db pool or transaction client
 * @param {string} courseId
 * @param {{ forUpdate?: boolean }} [options] lock the course row (publishing)
 */
async function loadDraft(db, courseId, { forUpdate = false } = {}) {
  const course = (
    await db.query(`SELECT * FROM courses WHERE id = $1 ${forUpdate ? "FOR UPDATE" : ""}`, [courseId])
  ).rows[0];
  if (!course) throw notFound("Course not found");

  // Run one after another: `db` may be a single transaction client, which can't run
  // queries concurrently.
  const run = async (queries) => {
    const results = [];
    for (const [text, params] of queries) results.push(await db.query(text, params));
    return results;
  };
  const [translations, prices, modules, moduleTr, lessons, lessonTr, resources, captions, live] = await run([
    ["SELECT * FROM course_translations WHERE course_id = $1 ORDER BY language_code", [courseId]],
    ["SELECT currency, amount_minor FROM course_prices WHERE course_id = $1 ORDER BY currency", [courseId]],
    ["SELECT * FROM course_modules WHERE course_id = $1 ORDER BY position, created_at", [courseId]],
    [
      `SELECT t.* FROM module_translations t JOIN course_modules m ON m.id = t.module_id
       WHERE m.course_id = $1 ORDER BY t.language_code`,
      [courseId],
    ],
    [
      `SELECT l.* FROM lessons l JOIN course_modules m ON m.id = l.module_id
       WHERE m.course_id = $1 ORDER BY l.position, l.created_at`,
      [courseId],
    ],
    [
      `SELECT t.* FROM lesson_translations t JOIN lessons l ON l.id = t.lesson_id
       JOIN course_modules m ON m.id = l.module_id WHERE m.course_id = $1 ORDER BY t.language_code`,
      [courseId],
    ],
    [
      `SELECT r.* FROM lesson_resources r JOIN lessons l ON l.id = r.lesson_id
       JOIN course_modules m ON m.id = l.module_id WHERE m.course_id = $1 ORDER BY r.position`,
      [courseId],
    ],
    [
      `SELECT c.* FROM lesson_captions c JOIN lessons l ON l.id = c.lesson_id
       JOIN course_modules m ON m.id = l.module_id WHERE m.course_id = $1 ORDER BY c.caption_language_code`,
      [courseId],
    ],
    [
      `SELECT lv.language_code, v.id, v.version_number, v.published_at
       FROM course_live_versions lv JOIN course_versions v ON v.id = lv.version_id
       WHERE lv.course_id = $1 ORDER BY lv.language_code`,
      [courseId],
    ],
  ]);

  // Every asset the draft references, fetched once.
  const assetIds = new Set([course.cover_image_id]);
  for (const t of lessonTr.rows) assetIds.add(t.video_id).add(t.document_id);
  for (const r of resources.rows) assetIds.add(r.asset_id);
  for (const c of captions.rows) assetIds.add(c.asset_id);
  assetIds.delete(null);
  const assetRows = assetIds.size
    ? (await db.query("SELECT * FROM media_assets WHERE id = ANY($1::uuid[])", [[...assetIds]])).rows
    : [];
  const assets = new Map(assetRows.map((a) => [a.id, assetRef(a)]));
  const asset = (id) => (id ? assets.get(id) ?? null : null);

  const moduleTrBy = byKey(moduleTr.rows, (r) => r.module_id);
  const lessonsBy = byKey(lessons.rows, (r) => r.module_id);
  const lessonTrBy = byKey(lessonTr.rows, (r) => r.lesson_id);
  const resourcesBy = byKey(resources.rows, (r) => `${r.lesson_id}|${r.language_code}`);
  const captionsBy = byKey(captions.rows, (r) => `${r.lesson_id}|${r.language_code}`);

  const toObject = (rows, fn) => Object.fromEntries((rows ?? []).map((r) => [r.language_code, fn(r)]));

  return {
    id: course.id,
    slug: course.slug,
    status: course.status,
    fallbackLanguageCode: course.fallback_language_code,
    accessDurationDays: course.access_duration_days,
    coverImage: asset(course.cover_image_id),
    firstPublishedAt: course.first_published_at,
    archivedAt: course.archived_at,
    contentUpdatedAt: course.content_updated_at,
    createdBy: course.created_by,
    createdAt: course.created_at,
    updatedAt: course.updated_at,
    prices: prices.rows.map((p) => ({ currency: p.currency, amountMinor: Number(p.amount_minor) })),
    translations: toObject(translations.rows, (t) => ({
      title: t.title,
      summary: t.summary,
      description: t.description,
      updatedAt: t.updated_at,
    })),
    liveVersions: live.rows.map((v) => ({
      languageCode: v.language_code,
      versionId: v.id,
      versionNumber: v.version_number,
      publishedAt: v.published_at,
    })),
    modules: modules.rows.map((m) => ({
      id: m.id,
      position: m.position,
      translations: toObject(moduleTrBy.get(m.id), (t) => ({ title: t.title, description: t.description })),
      lessons: (lessonsBy.get(m.id) ?? []).map((l) => ({
        id: l.id,
        type: l.type,
        position: l.position,
        estimatedMinutes: l.estimated_minutes,
        isPreview: l.is_preview,
        translations: toObject(lessonTrBy.get(l.id), (t) => ({
          title: t.title,
          summary: t.summary,
          body: t.body,
          video: asset(t.video_id),
          document: asset(t.document_id),
          resources: (resourcesBy.get(`${l.id}|${t.language_code}`) ?? []).map((r) => ({
            id: r.id,
            title: r.title,
            downloadable: r.downloadable,
            asset: asset(r.asset_id),
          })),
          captions: (captionsBy.get(`${l.id}|${t.language_code}`) ?? []).map((c) => ({
            languageCode: c.caption_language_code,
            asset: asset(c.asset_id),
          })),
          updatedAt: t.updated_at,
        })),
      })),
    })),
  };
}

/** Adds signed links to every asset in a draft tree (for the admin editor). */
function hydrateDraft(draft) {
  return {
    ...draft,
    coverImage: withUrl(draft.coverImage),
    modules: draft.modules.map((m) => ({
      ...m,
      lessons: m.lessons.map((l) => ({
        ...l,
        translations: Object.fromEntries(
          Object.entries(l.translations).map(([lang, t]) => [
            lang,
            {
              ...t,
              video: withUrl(t.video),
              document: withUrl(t.document),
              resources: t.resources.map((r) => ({ ...r, asset: withUrl(r.asset, { download: r.downloadable }) })),
              captions: t.captions.map((c) => ({ ...c, asset: withUrl(c.asset) })),
            },
          ])
        ),
      })),
    })),
  };
}

module.exports = { loadDraft, hydrateDraft, withUrl, assetRef };
