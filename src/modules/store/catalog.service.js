// The public course catalogue: published courses in the visitor's language (or the course's
// fallback language), their prices, their outline and the free preview lessons.
// Only titles and outlines are public; lesson content is served for preview lessons only.
const { query } = require("../../config/db");
const { notFound } = require("../../lib/errors");
const { withUrl } = require("../courses/draft");
const { hydrateSnapshot } = require("../courses/snapshot");

/** Published courses with the version served in `language` (else the fallback language). */
const LIVE_SQL = `SELECT c.id, c.slug, c.access_duration_days, c.first_published_at,
    v.id AS version_id, v.language_code, v.snapshot, v.published_at,
    COALESCE(cs.enabled, FALSE) AS awards_certificate, cs.credential_name, cs.validity_months
  FROM courses c
  JOIN LATERAL (
    SELECT v.* FROM course_live_versions lv JOIN course_versions v ON v.id = lv.version_id
    WHERE lv.course_id = c.id AND lv.language_code IN ($1, c.fallback_language_code)
    ORDER BY (lv.language_code = $1) DESC LIMIT 1
  ) v ON TRUE
  LEFT JOIN course_certificate_settings cs ON cs.course_id = c.id
  WHERE c.status = 'published'`;

async function defaultLanguage() {
  const { rows } = await query("SELECT code FROM languages WHERE is_default AND is_active LIMIT 1");
  return rows[0]?.code ?? "en";
}

async function pricesFor(courseIds) {
  if (!courseIds.length) return new Map();
  const { rows } = await query(
    "SELECT course_id, currency, amount_minor FROM course_prices WHERE course_id = ANY($1) ORDER BY currency",
    [courseIds]
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.course_id)) map.set(r.course_id, []);
    map.get(r.course_id).push({ currency: r.currency, amountMinor: Number(r.amount_minor) });
  }
  return map;
}

const lessonsOf = (snapshot) => snapshot.modules.flatMap((m) => m.lessons);

/** Card fields shared by the list and the detail page. */
function summary(row, prices) {
  const s = row.snapshot;
  const lessons = lessonsOf(s);
  return {
    id: row.id,
    slug: row.slug,
    title: s.title,
    summary: s.summary,
    languageCode: row.language_code,
    coverImage: withUrl(s.coverImage),
    accessDurationDays: row.access_duration_days,
    stats: {
      moduleCount: s.stats?.moduleCount ?? s.modules.length,
      lessonCount: s.stats?.lessonCount ?? lessons.length,
      estimatedMinutes: s.stats?.estimatedMinutes ?? 0,
      videoCount: lessons.filter((l) => l.type === "video").length,
      documentCount: lessons.filter((l) => l.type === "document").length,
      resourceCount: lessons.reduce((n, l) => n + (l.resources?.filter((r) => r.downloadable).length ?? 0), 0),
    },
    previewLessonCount: lessons.filter((l) => l.isPreview).length,
    certificate: row.awards_certificate
      ? { credentialName: row.credential_name || s.title, validityMonths: row.validity_months }
      : null,
    prices: prices.get(row.id) ?? [],
    publishedAt: row.first_published_at,
  };
}

/**
 * Published courses for the catalogue.
 * @param {{ language?: string, q?: string, currency?: string }} params
 */
async function listCatalog({ language, q, currency }) {
  const lang = language ?? (await defaultLanguage());
  const { rows } = await query(`${LIVE_SQL} ORDER BY c.first_published_at DESC NULLS LAST, c.created_at DESC`, [lang]);
  const prices = await pricesFor(rows.map((r) => r.id));
  let data = rows.map((r) => summary(r, prices));
  if (q) {
    const needle = q.toLowerCase();
    data = data.filter((c) => `${c.title} ${c.summary ?? ""}`.toLowerCase().includes(needle));
  }
  if (currency) data = data.filter((c) => c.prices.some((p) => p.currency === currency));
  return { data };
}

async function findLive(slugOrId, language) {
  const lang = language ?? (await defaultLanguage());
  const isUuid = /^[0-9a-f-]{36}$/i.test(slugOrId);
  const { rows } = await query(`${LIVE_SQL} AND ${isUuid ? "c.id = $2" : "c.slug = $2"}`, [lang, slugOrId]);
  if (!rows[0]) throw notFound("Course not found");
  return rows[0];
}

/** The course landing page: description and outline (titles only, plus which lessons are free). */
async function getCatalogCourse(slugOrId, { language }) {
  const row = await findLive(slugOrId, language);
  const prices = await pricesFor([row.id]);
  const s = row.snapshot;
  return {
    ...summary(row, prices),
    description: s.description,
    modules: s.modules.map((m) => ({
      id: m.id,
      title: m.title,
      description: m.description,
      lessons: m.lessons.map((l) => ({
        id: l.id,
        title: l.title,
        type: l.type,
        estimatedMinutes: l.estimatedMinutes ?? null,
        isPreview: Boolean(l.isPreview),
      })),
    })),
  };
}

/** A free preview lesson with signed media links. Other lessons are not available here. */
async function getPreviewLesson(slugOrId, lessonId, { language }) {
  const row = await findLive(slugOrId, language);
  const snapshot = hydrateSnapshot(row.snapshot);
  for (const m of snapshot.modules) {
    const lesson = m.lessons.find((l) => l.id === lessonId);
    if (lesson) {
      if (!lesson.isPreview) throw notFound("This lesson is not available as a free preview");
      return {
        course: { id: row.id, slug: row.slug, title: snapshot.title },
        module: { id: m.id, title: m.title },
        lesson,
        previews: snapshot.modules.flatMap((mm) =>
          mm.lessons.filter((l) => l.isPreview).map((l) => ({ id: l.id, title: l.title, type: l.type }))
        ),
      };
    }
  }
  throw notFound("Lesson not found");
}

/** Title and prices of published courses, for the cart and checkout. */
async function purchasableCourses(courseIds, language) {
  const lang = language ?? (await defaultLanguage());
  const { rows } = await query(`${LIVE_SQL} AND c.id = ANY($2)`, [lang, courseIds]);
  const prices = await pricesFor(rows.map((r) => r.id));
  return new Map(rows.map((r) => [r.id, { id: r.id, slug: r.slug, title: r.snapshot.title, coverImage: withUrl(r.snapshot.coverImage), prices: prices.get(r.id) ?? [] }]));
}

module.exports = { listCatalog, getCatalogCourse, getPreviewLesson, purchasableCourses, defaultLanguage };
