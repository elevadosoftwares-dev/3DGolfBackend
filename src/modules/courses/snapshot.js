// Builds the student-facing snapshot of a course in one language from the draft.
// Pure function: preview and publish use exactly the same output.
//
// Fallback: when a module or lesson has no translation in `languageCode`, its content
// is taken from the fallback language's PUBLISHED snapshot (never its draft, so
// unpublished edits can't leak). Lessons missing from both are left out with a warning.
const { withUrl } = require("./draft");

const SNAPSHOT_SCHEMA = 1;

/**
 * @param {object} draft from loadDraft()
 * @param {string} languageCode
 * @param {object | null} fallbackSnapshot live snapshot of draft.fallbackLanguageCode (null if none,
 *   or when building the fallback language itself)
 * @returns {{ snapshot: object, errors: object[], warnings: object[] }}
 */
function buildSnapshot(draft, languageCode, fallbackSnapshot) {
  const errors = [];
  const warnings = [];
  const fallbackLang = fallbackSnapshot ? draft.fallbackLanguageCode : null;
  const fbModules = new Map((fallbackSnapshot?.modules ?? []).map((m) => [m.id, m]));
  const fbLessons = new Map(
    (fallbackSnapshot?.modules ?? []).flatMap((m) => m.lessons.map((l) => [l.id, l]))
  );

  const ct = draft.translations[languageCode];
  let head;
  if (ct) {
    head = { title: ct.title, summary: ct.summary, description: ct.description, contentLanguage: languageCode };
  } else if (fallbackSnapshot) {
    const { title, summary, description, contentLanguage } = fallbackSnapshot;
    head = { title, summary, description, contentLanguage };
    warnings.push({ code: "COURSE_TEXT_FALLBACK", message: `Course title and description are shown in ${fallbackLang}` });
  } else {
    errors.push({ code: "COURSE_TITLE_MISSING", message: `Add a course title in ${languageCode}` });
    head = { title: null, summary: null, description: null, contentLanguage: languageCode };
  }

  const modules = [];
  for (const [mIndex, m] of draft.modules.entries()) {
    const label = `Module ${mIndex + 1}`;
    const lessons = [];
    for (const [lIndex, l] of m.lessons.entries()) {
      const lessonLabel = `${label}, lesson ${lIndex + 1}`;
      const t = l.translations[languageCode];
      if (t) {
        const lesson = {
          id: l.id,
          type: l.type,
          estimatedMinutes: l.estimatedMinutes,
          isPreview: Boolean(l.isPreview),
          title: t.title,
          summary: t.summary,
          body: t.body,
          contentLanguage: languageCode,
          video: t.video,
          document: t.document,
          resources: t.resources.map((r) => ({ title: r.title, downloadable: r.downloadable, asset: r.asset })),
          captions: t.captions.map((c) => ({ languageCode: c.languageCode, asset: c.asset })),
        };
        if (l.type === "video" && !t.video) {
          errors.push({ code: "VIDEO_MISSING", lessonId: l.id, message: `${lessonLabel} ("${t.title}") is a video lesson without a video` });
        }
        if (l.type === "document" && !t.document) {
          errors.push({ code: "DOCUMENT_MISSING", lessonId: l.id, message: `${lessonLabel} ("${t.title}") is a document lesson without a PDF` });
        }
        if (l.type === "text" && !t.body?.trim()) {
          errors.push({ code: "BODY_MISSING", lessonId: l.id, message: `${lessonLabel} ("${t.title}") is a text lesson without any text` });
        }
        lessons.push(lesson);
      } else if (fbLessons.has(l.id)) {
        // Copied exactly as published in the fallback language (type, media and text together);
        // the preview flag follows the current setting.
        lessons.push({ ...fbLessons.get(l.id), isPreview: Boolean(l.isPreview) });
        warnings.push({ code: "LESSON_FALLBACK", lessonId: l.id, message: `${lessonLabel} is shown in ${fallbackLang}` });
      } else {
        warnings.push({ code: "LESSON_OMITTED", lessonId: l.id, message: `${lessonLabel} has no ${languageCode} translation and is left out` });
      }
    }
    if (lessons.length === 0) {
      if (m.lessons.length) warnings.push({ code: "MODULE_OMITTED", moduleId: m.id, message: `${label} has no lessons in ${languageCode} and is left out` });
      continue;
    }

    const mt = m.translations[languageCode];
    const fbModule = fbModules.get(m.id);
    if (mt) {
      modules.push({ id: m.id, title: mt.title, description: mt.description, contentLanguage: languageCode, lessons });
    } else if (fbModule) {
      modules.push({ id: m.id, title: fbModule.title, description: fbModule.description, contentLanguage: fbModule.contentLanguage, lessons });
      warnings.push({ code: "MODULE_TITLE_FALLBACK", moduleId: m.id, message: `${label} title is shown in ${fallbackLang}` });
    } else {
      errors.push({ code: "MODULE_TITLE_MISSING", moduleId: m.id, message: `${label} needs a title in ${languageCode}` });
      modules.push({ id: m.id, title: null, description: null, contentLanguage: languageCode, lessons });
    }
  }

  const allLessons = modules.flatMap((m) => m.lessons);
  if (allLessons.length === 0) {
    errors.push({ code: "NO_LESSONS", message: `The course has no lessons available in ${languageCode}` });
  }

  const snapshot = {
    schema: SNAPSHOT_SCHEMA,
    courseId: draft.id,
    slug: draft.slug,
    languageCode,
    fallbackLanguageCode: draft.fallbackLanguageCode,
    ...head,
    coverImage: draft.coverImage,
    accessDurationDays: draft.accessDurationDays,
    modules,
    stats: {
      moduleCount: modules.length,
      lessonCount: allLessons.length,
      estimatedMinutes: allLessons.reduce((sum, l) => sum + (l.estimatedMinutes ?? 0), 0),
    },
  };
  return { snapshot, errors, warnings };
}

/** Every asset id a snapshot uses (to protect the files from deletion). */
function snapshotAssetIds(snapshot) {
  const ids = new Set();
  if (snapshot.coverImage) ids.add(snapshot.coverImage.id);
  for (const m of snapshot.modules) {
    for (const l of m.lessons) {
      if (l.video) ids.add(l.video.id);
      if (l.document) ids.add(l.document.id);
      for (const r of l.resources) ids.add(r.asset.id);
      for (const c of l.captions) ids.add(c.asset.id);
    }
  }
  return [...ids];
}

/**
 * Adds signed links to a snapshot. Download links only for downloadable resources.
 * Options for student views:
 *   sessionId: lesson videos and documents get short links tied to this login session
 *   lessonMedia: false leaves lesson videos and documents without links (course outline)
 */
function hydrateSnapshot(snapshot, { sessionId, lessonMedia = true } = {}) {
  const lessonLink = (ref) => (lessonMedia ? withUrl(ref, { sessionId }) : ref ?? null);
  return {
    ...snapshot,
    coverImage: withUrl(snapshot.coverImage),
    modules: snapshot.modules.map((m) => ({
      ...m,
      lessons: m.lessons.map((l) => ({
        ...l,
        video: lessonLink(l.video),
        document: lessonLink(l.document),
        resources: l.resources.map((r) => ({ ...r, asset: withUrl(r.asset, { download: r.downloadable }) })),
        captions: l.captions.map((c) => ({ ...c, asset: withUrl(c.asset) })),
      })),
    })),
  };
}

module.exports = { buildSnapshot, snapshotAssetIds, hydrateSnapshot, SNAPSHOT_SCHEMA };
