// How much of the platform is translated into each language: courses, quizzes, pages,
// emails, certificates, announcements and the app's own text. Shown in the admin under
// Languages so staff can see what is left after adding a language.
//
// Videos and PDFs are not counted on their own: a lesson's media counts as done when its
// translation has a video or PDF picked (one from the Shared folder is fine).
const { query } = require("../../config/db");
const { notFound } = require("../../lib/errors");
const { TEMPLATES } = require("../notifications/catalog");
const appTexts = require("../apptexts/apptexts.service");

const MAX_MISSING = 100;
const filled = (v) => typeof v === "string" && v.trim() !== "";
const short = (s, n = 80) => {
  const text = String(s ?? "").replace(/\s+/g, " ").trim();
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
};
const q = (lang) => `lang=${encodeURIComponent(lang)}`;

/**
 * Each area returns `{ items: [{ id, label, done, link }] }` (or done/total for app text).
 * `isDefault` areas whose base text is written in the default language count as done there.
 */
const AREAS = [
  {
    key: "courses",
    label: "Course titles and descriptions",
    async items(lang) {
      const { rows } = await query(
        `SELECT c.id, c.slug, COALESCE(fb.title, c.slug) AS title, (t.course_id IS NOT NULL) AS done
         FROM courses c
         LEFT JOIN course_translations fb ON fb.course_id = c.id AND fb.language_code = c.fallback_language_code
         LEFT JOIN course_translations t ON t.course_id = c.id AND t.language_code = $1
         WHERE c.status <> 'archived' ORDER BY title`,
        [lang]
      );
      return rows.map((r) => ({ id: r.id, label: r.title, done: r.done, link: `/courses/${r.id}?${q(lang)}` }));
    },
  },
  {
    key: "modules",
    label: "Modules",
    async items(lang) {
      const { rows } = await query(
        `SELECT m.id, c.id AS course_id, COALESCE(ct.title, c.slug) AS course, m.position,
                fb.title, (t.module_id IS NOT NULL) AS done
         FROM course_modules m JOIN courses c ON c.id = m.course_id
         LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
         LEFT JOIN module_translations fb ON fb.module_id = m.id AND fb.language_code = c.fallback_language_code
         LEFT JOIN module_translations t ON t.module_id = m.id AND t.language_code = $1
         WHERE c.status <> 'archived' ORDER BY course, m.position`,
        [lang]
      );
      return rows.map((r) => ({
        id: r.id, label: `${r.course} – ${r.title ?? `Module ${r.position + 1}`}`, done: r.done,
        link: `/courses/${r.course_id}?${q(lang)}`,
      }));
    },
  },
  {
    key: "lessons",
    label: "Lessons",
    async items(lang) {
      return (await lessonRows(lang)).map((r) => ({
        id: r.id, label: `${r.course} – ${r.title ?? "Lesson"}`, done: r.translated,
        link: `/courses/${r.course_id}?${q(lang)}`,
      }));
    },
  },
  {
    key: "lessonMedia",
    label: "Lesson videos and PDFs",
    hint: "Pick a video or PDF in this language, or one from the Shared folder.",
    async items(lang) {
      return (await lessonRows(lang))
        .filter((r) => r.type !== "text")
        .map((r) => ({
          id: r.id, label: `${r.course} – ${r.title ?? (r.type === "video" ? "Video lesson" : "PDF lesson")}`,
          done: r.type === "video" ? r.has_video : r.has_document,
          link: `/courses/${r.course_id}?${q(lang)}`,
        }));
    },
  },
  {
    key: "published",
    label: "Courses published in this language",
    hint: "Students see a course in this language only after it is published in it.",
    async items(lang) {
      const { rows } = await query(
        `SELECT c.id, COALESCE(ct.title, c.slug) AS title, (lv.course_id IS NOT NULL) AS done
         FROM courses c
         LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
         LEFT JOIN course_live_versions lv ON lv.course_id = c.id AND lv.language_code = $1
         WHERE c.status = 'published' ORDER BY title`,
        [lang]
      );
      return rows.map((r) => ({ id: r.id, label: r.title, done: r.done, link: `/courses/${r.id}?tab=publishing` }));
    },
  },
  {
    key: "assessments",
    label: "Quiz titles and instructions",
    baseInDefault: true,
    async items(lang) {
      const { rows } = await query(
        `SELECT id, title, translations->$1 AS t FROM assessments WHERE status <> 'archived' ORDER BY title`,
        [lang]
      );
      return rows.map((r) => ({ id: r.id, label: r.title, done: filled(r.t?.title), link: `/assessments/${r.id}` }));
    },
  },
  {
    key: "questions",
    label: "Quiz questions and answers",
    baseInDefault: true,
    async items(lang) {
      const { rows } = await query(
        `SELECT qn.id, qn.bank_id, b.title AS bank, qn.type, qn.prompt, qn.translations->$1 AS t,
                (SELECT COUNT(*)::int FROM question_options o WHERE o.question_id = qn.id) AS options
         FROM questions qn JOIN question_banks b ON b.id = qn.bank_id
         ORDER BY b.title, qn.position`,
        [lang]
      );
      return rows.map((r) => {
        const needsOptions = r.type === "single" || r.type === "multiple";
        const opts = r.t?.options;
        const optionsDone = !needsOptions || (Array.isArray(opts) && opts.length === r.options && opts.every(filled));
        return {
          id: r.id, label: `${r.bank} – ${short(r.prompt, 60)}`, done: filled(r.t?.prompt) && optionsDone,
          link: `/question-banks/${r.bank_id}`,
        };
      });
    },
  },
  {
    key: "certificates",
    label: "Certificate templates and credential names",
    baseInDefault: true,
    async items(lang) {
      const templates = await query(
        `SELECT id, name, translations->$1 AS t FROM certificate_templates ORDER BY name`,
        [lang]
      );
      const credentials = await query(
        `SELECT c.id, s.credential_name, s.credential_name_translations->>$1 AS t
         FROM course_certificate_settings s JOIN courses c ON c.id = s.course_id
         WHERE c.status <> 'archived' AND COALESCE(TRIM(s.credential_name), '') <> ''
         ORDER BY s.credential_name`,
        [lang]
      );
      return [
        ...templates.rows.map((r) => ({
          id: r.id, label: `Template: ${r.name}`, done: filled(r.t?.heading) && filled(r.t?.statement),
          link: "/certificates/templates",
        })),
        ...credentials.rows.map((r) => ({
          id: r.id, label: `Credential: ${r.credential_name}`, done: filled(r.t), link: `/courses/${r.id}?tab=certificate`,
        })),
      ];
    },
  },
  {
    key: "announcements",
    label: "Course announcements",
    baseInDefault: true,
    async items(lang) {
      const { rows } = await query(
        `SELECT a.id, a.course_id, a.title, a.translations->$1 AS t FROM announcements a
         JOIN courses c ON c.id = a.course_id WHERE c.status <> 'archived' ORDER BY a.created_at DESC`,
        [lang]
      );
      return rows.map((r) => ({
        id: r.id, label: r.title, done: filled(r.t?.title) && filled(r.t?.body),
        link: `/courses/${r.course_id}?tab=announcements`,
      }));
    },
  },
  {
    key: "faqs",
    label: "FAQs",
    async items(lang, defaultLang) {
      const { rows } = await query(
        `SELECT f.id, COALESCE(d.question, (SELECT question FROM faq_item_translations x WHERE x.faq_id = f.id LIMIT 1)) AS question,
                (t.faq_id IS NOT NULL) AS done
         FROM faq_items f
         LEFT JOIN faq_item_translations d ON d.faq_id = f.id AND d.language_code = $2
         LEFT JOIN faq_item_translations t ON t.faq_id = f.id AND t.language_code = $1
         WHERE f.is_published ORDER BY f.category NULLS FIRST, f.position`,
        [lang, defaultLang]
      );
      return rows.map((r) => ({ id: r.id, label: short(r.question), done: r.done, link: `/faqs?${q(lang)}` }));
    },
  },
  {
    key: "pages",
    label: "Policy and content pages",
    hint: "Counted once the page is published in this language.",
    async items(lang) {
      const { rows } = await query(
        `SELECT p.id, p.slug, (t.published_title IS NOT NULL) AS done
         FROM cms_pages p LEFT JOIN cms_page_translations t ON t.page_id = p.id AND t.language_code = $1
         WHERE p.is_system OR EXISTS (SELECT 1 FROM cms_page_translations x WHERE x.page_id = p.id AND x.published_title IS NOT NULL)
         ORDER BY p.slug`,
        [lang]
      );
      return rows.map((r) => ({ id: r.id, label: r.slug, done: r.done, link: `/pages/${r.slug}?${q(lang)}` }));
    },
  },
  {
    key: "emails",
    label: "Email templates",
    builtInLanguage: "en",
    async items(lang) {
      const { rows } = await query("SELECT template_key FROM email_template_texts WHERE language_code = $1", [lang]);
      const done = new Set(rows.map((r) => r.template_key));
      return Object.entries(TEMPLATES).map(([key, tpl]) => ({
        id: key, label: tpl.name, done: done.has(key), link: `/emails/templates/${key}?${q(lang)}`,
      }));
    },
  },
  {
    key: "appText",
    label: "App text (menus, buttons, messages)",
    async counts(lang) {
      return appTexts.countTranslated({ query }, "student", lang);
    },
    link: (lang) => `/app-text?language=${encodeURIComponent(lang)}&show=missing`,
  },
];

/** Lessons of non-archived courses with their fallback title and what `lang` has. */
async function lessonRows(lang) {
  const { rows } = await query(
    `SELECT l.id, l.type, c.id AS course_id, COALESCE(ct.title, c.slug) AS course,
            COALESCE(fb.title, t.title) AS title, (t.lesson_id IS NOT NULL) AS translated,
            (t.video_id IS NOT NULL) AS has_video, (t.document_id IS NOT NULL) AS has_document
     FROM lessons l JOIN course_modules m ON m.id = l.module_id JOIN courses c ON c.id = m.course_id
     LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
     LEFT JOIN lesson_translations fb ON fb.lesson_id = l.id AND fb.language_code = c.fallback_language_code
     LEFT JOIN lesson_translations t ON t.lesson_id = l.id AND t.language_code = $1
     WHERE c.status <> 'archived' ORDER BY course, m.position, l.position`,
    [lang]
  );
  return rows;
}

const percent = (done, total) => (total === 0 ? 100 : Math.floor((done / total) * 100));

async function languageStatus(language, defaultLang) {
  const lang = language.code;
  const areas = [];
  for (const area of AREAS) {
    const builtIn = (area.baseInDefault && lang === defaultLang) || area.builtInLanguage === lang;
    let done;
    let total;
    let missing = [];
    if (area.counts) {
      ({ done, total } = await area.counts(lang));
    } else {
      const items = await area.items(lang, defaultLang);
      total = items.length;
      if (builtIn) done = total;
      else {
        const open = items.filter((i) => !i.done);
        done = total - open.length;
        missing = open.slice(0, MAX_MISSING).map(({ id, label, link }) => ({ id, label, link }));
      }
    }
    areas.push({
      key: area.key, label: area.label, hint: area.hint ?? null, done, total, percent: percent(done, total),
      missingCount: total - done, missing, link: area.link ? area.link(lang) : null,
      builtIn: Boolean(builtIn),
    });
  }
  const done = areas.reduce((s, a) => s + a.done, 0);
  const total = areas.reduce((s, a) => s + a.total, 0);
  // Every area weighs the same, so 600 app texts don't hide untranslated courses.
  const counted = areas.filter((a) => a.total > 0);
  const overall = counted.length ? Math.floor(counted.reduce((s, a) => s + (a.done / a.total) * 100, 0) / counted.length) : 100;
  return { language, done, total, percent: overall, complete: done === total, areas };
}

async function allLanguages() {
  const { rows } = await query(
    `SELECT code, name, native_name AS "nativeName", is_active AS "isActive", is_default AS "isDefault"
     FROM languages ORDER BY is_default DESC, name`
  );
  return rows;
}

/** Summary for every language: overall and per-area done/total, without the missing lists. */
async function summary() {
  const languages = await allLanguages();
  const defaultLang = languages.find((l) => l.isDefault)?.code ?? "en";
  const out = [];
  for (const language of languages) {
    const s = await languageStatus(language, defaultLang);
    out.push({
      ...s,
      areas: s.areas.map(({ key, label, done, total, percent: p }) => ({ key, label, done, total, percent: p })),
    });
  }
  return out;
}

/** Full status of one language, with what is missing and where to fix it. */
async function detail(code) {
  const languages = await allLanguages();
  const language = languages.find((l) => l.code === code);
  if (!language) throw notFound("Language not found");
  const defaultLang = languages.find((l) => l.isDefault)?.code ?? "en";
  return languageStatus(language, defaultLang);
}

module.exports = { summary, detail, AREAS };
