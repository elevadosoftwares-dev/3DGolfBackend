// Certificates: templates, per-course settings, eligibility, automatic and manual issue,
// reissue, revocation, the register and public verification.
const crypto = require("crypto");
const { query, withTransaction } = require("../../config/db");
const env = require("../../config/env");
const { audit } = require("../../lib/audit");
const { userLanguage, localise } = require("../../lib/translations");
const { paginated } = require("../../lib/http");
const { AppError, badRequest, conflict, notFound } = require("../../lib/errors");
const { toCsv } = require("../../lib/csv");
const { signedMediaUrl } = require("../../lib/mediaUrls");
const notify = require("../notifications/notify");
const { renderCertificatePdf } = require("./pdf");
const { fullLayout } = require("./design");
const { catchUpCompletion } = require("../enrolments/completion");
const { scopeWhere } = require("../../lib/scope");
const renewal = require("./renewal");

const EXPORT_LIMIT = 10000;
const fullName = (first, last) => [first, last].filter(Boolean).join(" ");
const person = (id, first, last) => (id ? { id, name: fullName(first, last) || null } : null);
const fieldError = (code, message, field) => badRequest(code, message, [{ location: "body", field, message }]);

// ---------------------------------------------------------------------------
// Certificate numbers: "3DG-" + 8 characters without look-alikes (0/O, 1/I/L), e.g. 3DG-7K2M-9QXP.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
function randomNumber() {
  const bytes = crypto.randomBytes(8);
  const chars = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join("");
  return `3DG-${chars.slice(0, 4)}-${chars.slice(4)}`;
}
async function uniqueNumber(db) {
  for (;;) {
    const number = randomNumber();
    const { rows } = await db.query("SELECT 1 FROM certificates WHERE number = $1", [number]);
    if (!rows[0]) return number;
  }
}
const verifyUrlFor = (number) => `${env.certificateVerifyUrl}/${encodeURIComponent(number)}`;

// ---------------------------------------------------------------------------
// Templates

const TEMPLATE_SQL = `SELECT t.*,
    (SELECT COUNT(*)::int FROM course_certificate_settings s WHERE s.template_id = t.id) AS course_count,
    (SELECT COUNT(*)::int FROM certificates c WHERE c.template_id = t.id) AS certificate_count,
    lg.mime_type AS logo_mime, lg.original_name AS logo_name, lg.size_bytes AS logo_size, lg.title AS logo_title,
    sg.mime_type AS signature_mime, sg.original_name AS signature_name, sg.size_bytes AS signature_size, sg.title AS signature_title,
    dg.kind AS design_kind, dg.mime_type AS design_mime, dg.original_name AS design_name, dg.size_bytes AS design_size, dg.title AS design_title
  FROM certificate_templates t
  LEFT JOIN media_assets lg ON lg.id = t.logo_asset_id
  LEFT JOIN media_assets sg ON sg.id = t.signature_asset_id
  LEFT JOIN media_assets dg ON dg.id = t.design_asset_id`;

const imageRef = (id, mime, name, size, title) =>
  id ? { id, kind: "image", title: title ?? null, mimeType: mime, originalName: name, sizeBytes: Number(size), url: signedMediaUrl(id).url } : null;

function toTemplate(r) {
  return {
    id: r.id,
    name: r.name,
    heading: r.heading,
    statement: r.statement,
    footerText: r.footer_text,
    signatoryName: r.signatory_name,
    signatoryTitle: r.signatory_title,
    logo: imageRef(r.logo_asset_id, r.logo_mime, r.logo_name, r.logo_size, r.logo_title),
    signature: imageRef(r.signature_asset_id, r.signature_mime, r.signature_name, r.signature_size, r.signature_title),
    accentColor: r.accent_color,
    // The client's own design (image or PDF) printed behind the details; null = built-in layout.
    design: r.design_asset_id
      ? { id: r.design_asset_id, kind: r.design_kind, title: r.design_title ?? null, mimeType: r.design_mime, originalName: r.design_name, sizeBytes: Number(r.design_size), url: signedMediaUrl(r.design_asset_id).url }
      : null,
    designLayout: fullLayout(r.design_layout),
    translations: r.translations ?? {},
    usage: { courses: r.course_count, certificates: r.certificate_count },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const TEMPLATE_COLUMNS = {
  name: "name",
  heading: "heading",
  statement: "statement",
  footerText: "footer_text",
  signatoryName: "signatory_name",
  signatoryTitle: "signatory_title",
  logoAssetId: "logo_asset_id",
  signatureAssetId: "signature_asset_id",
  accentColor: "accent_color",
  designAssetId: "design_asset_id",
  designLayout: "design_layout",
  translations: "translations",
};

const templateAudit = (r) => Object.fromEntries(Object.entries(TEMPLATE_COLUMNS).map(([k, col]) => [k, r[col]]));

async function findTemplate(db, id) {
  return (await db.query(`${TEMPLATE_SQL} WHERE t.id = $1`, [id])).rows[0] ?? null;
}

/** Logo and signature must be PNG or JPEG images (the PDF library can't embed others). */
async function assertImages(db, input) {
  for (const field of ["logoAssetId", "signatureAssetId"]) {
    const id = input[field];
    if (!id) continue;
    const { rows } = await db.query("SELECT kind, mime_type, purpose FROM media_assets WHERE id = $1", [id]);
    const a = rows[0];
    if (!a || a.purpose !== "content") throw fieldError("ASSET_NOT_FOUND", "File not found", field);
    if (a.kind !== "image" || !["image/png", "image/jpeg"].includes(a.mime_type)) {
      throw fieldError("WRONG_FILE_KIND", "Use a PNG or JPEG image", field);
    }
  }
  if (input.designAssetId) {
    const { rows } = await db.query("SELECT mime_type, purpose FROM media_assets WHERE id = $1", [input.designAssetId]);
    const a = rows[0];
    if (!a || a.purpose !== "content") throw fieldError("ASSET_NOT_FOUND", "File not found", "designAssetId");
    if (!["image/png", "image/jpeg", "application/pdf"].includes(a.mime_type)) {
      throw fieldError("WRONG_FILE_KIND", "Use a PDF, PNG or JPEG file", "designAssetId");
    }
  }
}

function uniqueNameError(err) {
  if (err.code === "23505" && /certificate_templates_name/.test(err.constraint ?? "")) {
    return fieldError("NAME_TAKEN", "A template with this name already exists", "name");
  }
  return err;
}

async function listTemplates() {
  const { rows } = await query(`${TEMPLATE_SQL} ORDER BY t.name`);
  return { data: rows.map(toTemplate) };
}

async function getTemplate(id) {
  const row = await findTemplate({ query }, id);
  if (!row) throw notFound("Template not found");
  return toTemplate(row);
}

async function createTemplate(actor, input, ctx) {
  return withTransaction(async (db) => {
    await assertImages(db, input);
    const keys = Object.keys(TEMPLATE_COLUMNS).filter((k) => input[k] !== undefined);
    const cols = keys.map((k) => TEMPLATE_COLUMNS[k]);
    const values = keys.map((k) => input[k]);
    let id;
    try {
      ({ id } = (await db.query(
        `INSERT INTO certificate_templates (${[...cols, "created_by", "updated_by"].join(", ")})
         VALUES (${[...values, actor.id, actor.id].map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
        [...values, actor.id, actor.id]
      )).rows[0]);
    } catch (err) {
      throw uniqueNameError(err);
    }
    const row = await findTemplate(db, id);
    await audit(db, { actor, action: "certificate_template.created", entityType: "certificate_template", entityId: id, after: templateAudit(row), ctx });
    return toTemplate(row);
  });
}

async function updateTemplate(actor, id, patch, ctx) {
  return withTransaction(async (db) => {
    const before = (await db.query("SELECT * FROM certificate_templates WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!before) throw notFound("Template not found");
    await assertImages(db, patch);
    const keys = Object.keys(TEMPLATE_COLUMNS).filter((k) => patch[k] !== undefined);
    if (keys.length) {
      const sets = keys.map((k, i) => `${TEMPLATE_COLUMNS[k]} = $${i + 2}`);
      try {
        await db.query(
          `UPDATE certificate_templates SET ${sets.join(", ")}, updated_by = $${keys.length + 2}, updated_at = NOW() WHERE id = $1`,
          [id, ...keys.map((k) => patch[k]), actor.id]
        );
      } catch (err) {
        throw uniqueNameError(err);
      }
    }
    const row = await findTemplate(db, id);
    await audit(db, {
      actor, action: "certificate_template.updated", entityType: "certificate_template", entityId: id,
      before: templateAudit(before), after: templateAudit(row), ctx,
    });
    return toTemplate(row);
  });
}

/** Deletes a template no course uses. Issued certificates keep their frozen copy. */
async function deleteTemplate(actor, id, ctx) {
  return withTransaction(async (db) => {
    const before = (await db.query("SELECT * FROM certificate_templates WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!before) throw notFound("Template not found");
    const { rows } = await db.query("SELECT COUNT(*)::int AS n FROM course_certificate_settings WHERE template_id = $1", [id]);
    if (rows[0].n) throw conflict("TEMPLATE_IN_USE", `${rows[0].n} course(s) use this template. Choose another template for them first.`);
    await db.query("DELETE FROM certificate_templates WHERE id = $1", [id]);
    await audit(db, { actor, action: "certificate_template.deleted", entityType: "certificate_template", entityId: id, before: templateAudit(before), ctx });
  });
}

/**
 * A sample certificate with this template, marked SAMPLE. `draft` previews unsaved design
 * changes ({ designAssetId, designLayout }) without saving them.
 */
async function previewTemplate(id, draft = {}) {
  const saved = await findTemplate({ query }, id);
  if (!saved) throw notFound("Template not found");
  if (draft.designAssetId) await assertImages({ query }, { designAssetId: draft.designAssetId });
  const t = {
    ...saved,
    ...(draft.designAssetId !== undefined && { design_asset_id: draft.designAssetId }),
    ...(draft.designLayout !== undefined && { design_layout: draft.designLayout }),
  };
  const number = "3DG-SAMP-LE00";
  return renderCertificatePdf({
    number,
    content: contentFrom({
      template: t,
      studentName: "Alex Example",
      courseTitle: "Course title",
      credentialName: "Credential name",
      number,
    }),
    awardedAt: new Date(),
    expiresAt: null,
    logoAssetId: t.logo_asset_id,
    signatureAssetId: t.signature_asset_id,
    designAssetId: t.design_asset_id,
    watermark: "sample",
  });
}

// ---------------------------------------------------------------------------
// Course settings

/** The course with its title in `lang` (else the fallback language's title). */
async function courseRow(db, courseId, lang = null) {
  const { rows } = await db.query(
    `SELECT c.id, c.slug, COALESCE(lt.title, ct.title) AS title FROM courses c
     LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
     LEFT JOIN course_translations lt ON lt.course_id = c.id AND lt.language_code = $2
     WHERE c.id = $1`,
    [courseId, lang]
  );
  return rows[0] ?? null;
}

async function settingsRow(db, courseId) {
  return (await db.query("SELECT * FROM course_certificate_settings WHERE course_id = $1", [courseId])).rows[0] ?? null;
}

async function toSettings(db, course, s) {
  const template = s?.template_id
    ? (await db.query("SELECT id, name FROM certificate_templates WHERE id = $1", [s.template_id])).rows[0]
    : null;
  const counts = (await db.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'active' AND (expires_at IS NULL OR expires_at > NOW()))::int AS active,
            COUNT(*) FILTER (WHERE status = 'active' AND expires_at <= NOW())::int AS expired,
            COUNT(*) FILTER (WHERE status = 'revoked')::int AS revoked
     FROM certificates WHERE course_id = $1`,
    [course.id]
  )).rows[0];
  return {
    courseId: course.id,
    enabled: Boolean(s?.enabled),
    template: template ? { id: template.id, name: template.name } : null,
    credentialName: s?.credential_name ?? null,
    credentialNameTranslations: s?.credential_name_translations ?? {},
    // What gets printed when credentialName is empty.
    defaultCredentialName: course.title ?? course.slug,
    validityMonths: s?.validity_months ?? null,
    // Renewal rules and options (only used when certificates expire).
    ...(await renewal.renewalSettings(db, course.id, s)),
    updatedAt: s?.updated_at ?? null,
    certificates: counts,
  };
}

async function getCourseSettings(courseId) {
  const db = { query };
  const course = await courseRow(db, courseId);
  if (!course) throw notFound("Course not found");
  return toSettings(db, course, await settingsRow(db, courseId));
}

/**
 * Saves a course's certificate settings. Switching certificates on also issues them to
 * students who already meet the requirements (`issuedNow`).
 */
async function saveCourseSettings(actor, courseId, input, ctx) {
  return withTransaction(async (db) => {
    const course = await courseRow(db, courseId);
    if (!course) throw notFound("Course not found");
    if (input.enabled && !input.templateId) throw fieldError("TEMPLATE_REQUIRED", "Choose a template to switch certificates on", "templateId");
    if (input.templateId) {
      const { rows } = await db.query("SELECT 1 FROM certificate_templates WHERE id = $1", [input.templateId]);
      if (!rows[0]) throw fieldError("TEMPLATE_NOT_FOUND", "Template not found", "templateId");
    }
    const before = await settingsRow(db, courseId);
    const optionsBefore = await renewal.optionRows(db, courseId);
    await db.query(
      `INSERT INTO course_certificate_settings (course_id, enabled, template_id, credential_name, validity_months, updated_by, updated_at,
         credential_name_translations)
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), COALESCE($7::jsonb, '{}'::jsonb))
       ON CONFLICT (course_id) DO UPDATE SET enabled = EXCLUDED.enabled, template_id = EXCLUDED.template_id,
         credential_name = EXCLUDED.credential_name, validity_months = EXCLUDED.validity_months,
         credential_name_translations = COALESCE($7::jsonb, course_certificate_settings.credential_name_translations),
         updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
      [courseId, input.enabled, input.templateId ?? null, input.credentialName || null, input.validityMonths ?? null, actor.id,
        input.credentialNameTranslations === undefined
          ? null
          : JSON.stringify(Object.fromEntries(Object.entries(input.credentialNameTranslations).filter(([, v]) => v)))]
    );
    await renewal.saveRenewalSettings(db, courseId, input);
    const after = await settingsRow(db, courseId);
    const optionsAfter = await renewal.optionRows(db, courseId);
    const shape = (s, options) => s && {
      enabled: s.enabled, templateId: s.template_id, credentialName: s.credential_name,
      credentialNameTranslations: s.credential_name_translations, validityMonths: s.validity_months,
      ...renewal.renewalAudit(s, options),
    };
    await audit(db, {
      actor, action: "certificate_settings.updated", entityType: "course", entityId: courseId,
      before: shape(before, optionsBefore), after: shape(after, optionsAfter), ctx,
    });
    let issuedNow = 0;
    if (after.enabled && !before?.enabled) {
      const { rows } = await db.query(
        "SELECT id FROM enrolments WHERE course_id = $1 AND completed_at IS NOT NULL AND revoked_at IS NULL ORDER BY completed_at",
        [courseId]
      );
      for (const e of rows) if (await issueIfEligible(db, e.id)) issuedNow++;
    }
    return { ...(await toSettings(db, course, after)), issuedNow };
  });
}

// ---------------------------------------------------------------------------
// Eligibility

/**
 * What a student still needs for this course's certificate. Required assessments count
 * as passed once the student can see the pass (results hidden until released don't).
 */
async function eligibilityFor(db, enrolment) {
  const settings = await settingsRow(db, enrolment.course_id);
  const { rows } = await db.query(
    `SELECT a.id, a.title, a.translations, EXISTS (
        SELECT 1 FROM assessment_attempts t
        WHERE t.assessment_id = a.id AND t.user_id = $2 AND t.status = 'graded' AND t.passed
          AND (t.result_visibility <> 'none' OR t.results_released_at IS NOT NULL)
      ) AS passed
     FROM assessments a
     WHERE a.course_id = $1 AND a.status = 'published' AND a.is_required
     ORDER BY a.created_at`,
    [enrolment.course_id, enrolment.user_id]
  );
  const lang = await userLanguage(db, enrolment.user_id);
  const enabled = Boolean(settings?.enabled);
  const lessonsComplete = Boolean(enrolment.completed_at);
  const accessRevoked = Boolean(enrolment.revoked_at);
  const missing = [];
  if (!enabled) missing.push("certificates_off");
  if (accessRevoked) missing.push("access_revoked");
  if (!lessonsComplete) missing.push("lessons");
  if (rows.some((r) => !r.passed)) missing.push("assessments");
  return {
    certificatesEnabled: enabled,
    lessonsComplete,
    lessonsCompletedAt: enrolment.completed_at,
    accessRevoked,
    // Titles in the student's language (staff screens show the same; translations are optional).
    requiredAssessments: rows.map((r) => ({ id: r.id, title: localise(r, r.translations, lang, ["title"]).title, passed: r.passed })),
    eligible: missing.length === 0,
    missing,
  };
}

// ---------------------------------------------------------------------------
// Issuing

/** The texts and branding printed on a certificate, in `lang` where the template has a translation. */
function contentFrom({ template, studentName, courseTitle, credentialName, number, lang = null }) {
  const t = localise(
    { heading: template.heading, statement: template.statement, footerText: template.footer_text, signatoryTitle: template.signatory_title },
    template.translations, lang, ["heading", "statement", "footerText", "signatoryTitle"]
  );
  return {
    languageCode: lang ?? "en",
    heading: t.heading,
    statement: t.statement,
    footerText: t.footerText,
    signatoryName: template.signatory_name,
    signatoryTitle: t.signatoryTitle,
    accentColor: template.accent_color,
    // Where the details go on the template's own design (null: built-in layout).
    design: template.design_asset_id ? fullLayout(template.design_layout) : null,
    templateName: template.name,
    studentName,
    courseTitle,
    credentialName,
    verifyUrl: verifyUrlFor(number),
  };
}

/** Inserts a certificate inside the caller's transaction, freezing what it prints. */
async function insertCertificate(db, { enrolment, templateId, issueType, override = false, reason = null, actor = null, replaces = null, awardedAt = null, expiresAt }) {
  const template = (await db.query("SELECT * FROM certificate_templates WHERE id = $1", [templateId])).rows[0];
  const settings = await settingsRow(db, enrolment.course_id);
  // Printed in the student's language (when the texts are translated).
  const lang = await userLanguage(db, enrolment.user_id);
  const course = await courseRow(db, enrolment.course_id, lang);
  const user = (await db.query("SELECT first_name, last_name FROM users WHERE id = $1", [enrolment.user_id])).rows[0];
  const courseTitle = course.title ?? course.slug;
  const number = await uniqueNumber(db);
  const content = contentFrom({
    template,
    studentName: fullName(user.first_name, user.last_name),
    courseTitle,
    credentialName: (lang && settings?.credential_name_translations?.[lang]) || settings?.credential_name || courseTitle,
    number,
    lang,
  });
  const validity = settings?.validity_months ?? null;
  const { rows } = await db.query(
    `INSERT INTO certificates (number, user_id, course_id, enrolment_id, template_id, issue_type, override, issue_reason,
       issued_by, awarded_at, expires_at, content, logo_asset_id, signature_asset_id, replaces_id, design_asset_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, NOW()),
       CASE WHEN $11::boolean THEN $12::timestamptz WHEN $13::int IS NULL THEN NULL ELSE NOW() + make_interval(months => $13::int) END,
       $14, $15, $16, $17, $18)
     RETURNING id`,
    [
      number, enrolment.user_id, enrolment.course_id, enrolment.id, template.id, issueType, override, reason,
      actor?.id ?? null, awardedAt, expiresAt !== undefined, expiresAt ?? null, validity,
      JSON.stringify(content), template.logo_asset_id, template.signature_asset_id, replaces, template.design_asset_id,
    ]
  );
  return findCertificate(db, rows[0].id);
}

const certAudit = (c) => ({
  number: c.number,
  userId: c.user_id,
  courseId: c.course_id,
  status: c.status,
  issueType: c.issue_type,
  override: c.override,
  reason: c.issue_reason,
  expiresAt: c.expires_at,
  revokeReason: c.revoke_reason,
});

/** Queues the "certificate issued" email on the issuing transaction. */
const queueIssuedEmail = (db, cert) => notify.certificateIssued(db, cert);

/**
 * Issues the course certificate if the student has just become eligible. Called inside the
 * transaction that completed the last lesson or passed the last required assessment.
 * Issues at most once per student and course: a revoked certificate is never re-issued
 * automatically (staff can issue one manually).
 * @returns {Promise<object|null>} the certificate row, or null
 */
async function issueIfEligible(db, enrolmentId) {
  // Locking the enrolment serialises concurrent triggers for the same student.
  const enrolment = (await db.query("SELECT * FROM enrolments WHERE id = $1 FOR UPDATE", [enrolmentId])).rows[0];
  if (!enrolment) return null;
  // Finishing a renewal course renews the certificate it was chosen for.
  const [renewed] = await renewal.completeRenewalsFor(db, enrolment);
  const existing = await db.query("SELECT 1 FROM certificates WHERE user_id = $1 AND course_id = $2 LIMIT 1", [enrolment.user_id, enrolment.course_id]);
  if (existing.rows[0]) return renewed ?? null;
  const eligibility = await eligibilityFor(db, enrolment);
  if (!eligibility.eligible) return renewed ?? null;
  const settings = await settingsRow(db, enrolment.course_id);
  const cert = await insertCertificate(db, { enrolment, templateId: settings.template_id, issueType: "automatic" });
  await audit(db, { actor: null, action: "certificate.issued", entityType: "certificate", entityId: cert.id, after: certAudit(cert) });
  await queueIssuedEmail(db, cert);
  return cert;
}

/**
 * Renews a certificate after the student completed a renewal option: a reissue with a new
 * expiry date (inside the caller's transaction). The award date is kept.
 */
async function renewCertificate(db, old, { reason, renewalId }) {
  const settings = await settingsRow(db, old.course_id);
  const templateId = settings?.template_id ?? old.template_id;
  const enrolment = (await db.query("SELECT * FROM enrolments WHERE id = $1", [old.enrolment_id])).rows[0];
  const expiresAt = renewal.renewedExpiry(old, settings, settings?.validity_months ?? null);
  await db.query("UPDATE certificates SET status = 'superseded', superseded_at = NOW() WHERE id = $1", [old.id]);
  const cert = await insertCertificate(db, {
    enrolment, templateId, issueType: "reissue", reason, replaces: old.id, awardedAt: old.awarded_at, expiresAt,
  });
  await audit(db, {
    actor: null, action: "certificate.renewed", entityType: "certificate", entityId: cert.id,
    before: certAudit(old), after: { ...certAudit(cert), renewalId },
  });
  await db.query(
    `UPDATE certificate_renewal_requests SET status = 'closed', outcome = 'renewed', closed_at = NOW(), close_note = 'Renewed by the student'
     WHERE certificate_id = $1 AND status = 'open'`,
    [old.id]
  );
  await queueIssuedEmail(db, cert);
  return cert;
}

/** Runs issueIfEligible for the enrolment of a graded attempt, if it passed. */
async function issueAfterPass(db, attempt) {
  if (attempt.status !== "graded" || !attempt.passed) return null;
  if (attempt.result_visibility === "none" && !attempt.results_released_at) return null;
  return issueIfEligible(db, attempt.enrolment_id);
}

// ---------------------------------------------------------------------------
// Reading

const SELECT_SQL = `SELECT k.*,
    u.email, u.first_name, u.last_name,
    c.slug AS course_slug, ct.title AS course_title,
    ib.first_name AS issued_by_first, ib.last_name AS issued_by_last,
    rb.first_name AS revoked_by_first, rb.last_name AS revoked_by_last,
    tp.name AS template_name,
    rp.number AS replaces_number,
    nx.id AS replaced_by_id, nx.number AS replaced_by_number,
    rr.id AS renewal_id, rr.note AS renewal_note, rr.requested_at AS renewal_requested_at
  FROM certificates k
  JOIN users u ON u.id = k.user_id
  JOIN courses c ON c.id = k.course_id
  LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
  LEFT JOIN users ib ON ib.id = k.issued_by
  LEFT JOIN users rb ON rb.id = k.revoked_by
  LEFT JOIN certificate_templates tp ON tp.id = k.template_id
  LEFT JOIN certificates rp ON rp.id = k.replaces_id
  LEFT JOIN certificates nx ON nx.replaces_id = k.id
  LEFT JOIN certificate_renewal_requests rr ON rr.certificate_id = k.id AND rr.status = 'open'`;

async function findCertificate(db, id) {
  return (await db.query(`${SELECT_SQL} WHERE k.id = $1`, [id])).rows[0] ?? null;
}

/** active (valid now), expired, revoked or superseded. */
function displayStatus(r) {
  if (r.status !== "active") return r.status;
  return r.expires_at && new Date(r.expires_at) <= new Date() ? "expired" : "active";
}

function toCertificate(r) {
  return {
    id: r.id,
    number: r.number,
    status: displayStatus(r),
    student: { id: r.user_id, email: r.email, firstName: r.first_name, lastName: r.last_name },
    course: { id: r.course_id, slug: r.course_slug, title: r.course_title },
    enrolmentId: r.enrolment_id,
    // As printed on the certificate.
    studentName: r.content.studentName,
    credentialName: r.content.credentialName,
    template: r.template_id ? { id: r.template_id, name: r.template_name } : null,
    issueType: r.issue_type,
    override: r.override,
    issueReason: r.issue_reason,
    issuedBy: person(r.issued_by, r.issued_by_first, r.issued_by_last),
    issuedAt: r.issued_at,
    awardedAt: r.awarded_at,
    expiresAt: r.expires_at,
    verifyUrl: r.content.verifyUrl,
    replaces: r.replaces_id ? { id: r.replaces_id, number: r.replaces_number } : null,
    replacedBy: r.replaced_by_id ? { id: r.replaced_by_id, number: r.replaced_by_number, at: r.superseded_at } : null,
    revoked: r.revoked_at
      ? { at: r.revoked_at, by: person(r.revoked_by, r.revoked_by_first, r.revoked_by_last), reason: r.revoke_reason }
      : null,
    // The student asked to renew it (from a reminder email); closed by a reissue or a dismissal.
    renewalRequest: r.renewal_id ? { id: r.renewal_id, note: r.renewal_note, requestedAt: r.renewal_requested_at } : null,
  };
}

function buildFilters({ q, courseId, userId, enrolmentId, status, issueType, override, renewal, from, to, courseIds }) {
  const where = [];
  const values = [];
  scopeWhere(courseIds, "k.course_id", where, values);
  const add = (sql, value) => {
    values.push(value);
    where.push(sql.replaceAll("?", `$${values.length}`));
  };
  if (q) {
    values.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    const p = `$${values.length}`;
    where.push(`(k.number ILIKE ${p} OR u.email ILIKE ${p} OR (u.first_name || ' ' || u.last_name) ILIKE ${p}
      OR c.slug ILIKE ${p} OR ct.title ILIKE ${p} OR k.content->>'credentialName' ILIKE ${p})`);
  }
  if (courseId) add("k.course_id = ?", courseId);
  if (userId) add("k.user_id = ?", userId);
  if (enrolmentId) add("k.enrolment_id = ?", enrolmentId);
  if (status === "active") where.push("k.status = 'active' AND (k.expires_at IS NULL OR k.expires_at > NOW())");
  if (status === "expired") where.push("k.status = 'active' AND k.expires_at <= NOW()");
  if (status === "revoked" || status === "superseded") add("k.status = ?", status);
  if (issueType) add("k.issue_type = ?", issueType);
  if (override !== undefined) add("k.override = ?", override);
  if (renewal === "requested") where.push("EXISTS (SELECT 1 FROM certificate_renewal_requests x WHERE x.certificate_id = k.id AND x.status = 'open')");
  if (from) add("k.issued_at >= ?", from);
  if (to) add("k.issued_at < ?", to);
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

const FROM_SQL = `FROM certificates k JOIN users u ON u.id = k.user_id JOIN courses c ON c.id = k.course_id
  LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code`;

const ORDER_SQL = {
  newest: "k.issued_at DESC",
  oldest: "k.issued_at ASC",
  expiring: "k.expires_at ASC NULLS LAST, k.issued_at DESC",
};

/** The certificate register. */
async function listCertificates({ sort, page, pageSize, ...filters }) {
  const { whereSql, values } = buildFilters(filters);
  const count = await query(`SELECT COUNT(*)::int AS total ${FROM_SQL} ${whereSql}`, values);
  const pageValues = [...values, pageSize, (page - 1) * pageSize];
  const { rows } = await query(
    `${SELECT_SQL} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, k.id
     LIMIT $${pageValues.length - 1} OFFSET $${pageValues.length}`,
    pageValues
  );
  return paginated(rows.map(toCertificate), count.rows[0].total, { page, pageSize });
}

async function getCertificate(id) {
  const row = await findCertificate({ query }, id);
  if (!row) throw notFound("Certificate not found");
  return { ...toCertificate(row), renewals: await renewal.renewalsForCertificate({ query }, id) };
}

const pdfInput = (r) => ({
  number: r.number,
  content: r.content,
  awardedAt: r.awarded_at,
  expiresAt: r.expires_at,
  logoAssetId: r.logo_asset_id,
  signatureAssetId: r.signature_asset_id,
  designAssetId: r.design_asset_id,
  watermark: r.status === "active" ? null : r.status,
});

/** The PDF for staff; revoked and replaced certificates are watermarked. */
async function certificatePdf(id) {
  const row = await findCertificate({ query }, id);
  if (!row) throw notFound("Certificate not found");
  return { number: row.number, pdf: await renderCertificatePdf(pdfInput(row)) };
}

/**
 * The enrolment with `completed_at` caught up: lessons removed in a newer course version
 * can leave every lesson done but the enrolment not marked complete. May issue the
 * certificate the student now qualifies for.
 */
async function caughtUp(enrolment) {
  if (enrolment.completed_at || enrolment.revoked_at) return enrolment;
  const [done] = await withTransaction((db) => catchUpCompletion(db, { enrolmentId: enrolment.id }));
  return done ? { ...enrolment, completed_at: done.completedAt } : enrolment;
}

/** Eligibility and certificate history of one enrolment, for staff. */
async function enrolmentCertificate(enrolmentId) {
  const db = { query };
  const found = (await query("SELECT * FROM enrolments WHERE id = $1", [enrolmentId])).rows[0];
  if (!found) throw notFound("Enrolment not found");
  const enrolment = await caughtUp(found);
  const { rows } = await query(`${SELECT_SQL} WHERE k.user_id = $1 AND k.course_id = $2 ORDER BY k.issued_at DESC`, [enrolment.user_id, enrolment.course_id]);
  const certificates = rows.map(toCertificate);
  return {
    enrolmentId,
    eligibility: await eligibilityFor(db, enrolment),
    current: certificates.find((c) => c.status === "active" || c.status === "expired") ?? null,
    certificates,
  };
}

// ---------------------------------------------------------------------------
// Staff actions

/**
 * Issues a certificate by hand. A student who doesn't meet the requirements needs
 * `override: true`; the reason is required either way and the override is audited.
 */
async function issueManually(actor, { enrolmentId, reason, override = false }, ctx) {
  return toCertificate(
    await withTransaction(async (db) => {
      const enrolment = (await db.query("SELECT * FROM enrolments WHERE id = $1 FOR UPDATE", [enrolmentId])).rows[0];
      if (!enrolment) throw fieldError("ENROLMENT_NOT_FOUND", "Enrolment not found", "enrolmentId");
      const settings = await settingsRow(db, enrolment.course_id);
      if (!settings?.enabled) {
        throw conflict("CERTIFICATES_OFF", "This course doesn't award certificates. Switch them on in the course's certificate settings first.");
      }
      const active = await db.query("SELECT number FROM certificates WHERE user_id = $1 AND course_id = $2 AND status = 'active'", [enrolment.user_id, enrolment.course_id]);
      if (active.rows[0]) {
        throw conflict("CERTIFICATE_EXISTS", `This student already has certificate ${active.rows[0].number} for this course. Reissue it instead.`);
      }
      const eligibility = await eligibilityFor(db, enrolment);
      if (!eligibility.eligible && !override) {
        throw new AppError(409, "NOT_ELIGIBLE", "The student hasn't met the requirements. Confirm an override to issue anyway.", { eligibility });
      }
      const cert = await insertCertificate(db, {
        enrolment, templateId: settings.template_id, issueType: "manual", override: !eligibility.eligible, reason, actor,
      });
      await audit(db, {
        actor, action: cert.override ? "certificate.issued_override" : "certificate.issued", entityType: "certificate", entityId: cert.id,
        after: { ...certAudit(cert), missing: eligibility.missing }, ctx,
      });
      await queueIssuedEmail(db, cert);
      return cert;
    })
  );
}

/**
 * Replaces a current certificate with a new one (new number, today's details such as a
 * corrected name, the course's current template). The original award date is kept; the
 * expiry is kept unless `expiresAt` is given (null = no expiry), which also serves as renewal.
 */
async function reissue(actor, id, { reason, expiresAt }, ctx) {
  return toCertificate(
    await withTransaction(async (db) => {
      const old = (await db.query("SELECT * FROM certificates WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!old) throw notFound("Certificate not found");
      if (old.status !== "active") throw conflict("NOT_CURRENT", "Only a current (or expired) certificate can be reissued");
      const enrolment = (await db.query("SELECT * FROM enrolments WHERE id = $1 FOR UPDATE", [old.enrolment_id])).rows[0];
      const settings = await settingsRow(db, old.course_id);
      const templateId = settings?.template_id ?? old.template_id;
      if (!templateId) throw conflict("NO_TEMPLATE", "Choose a certificate template for this course first");
      await db.query("UPDATE certificates SET status = 'superseded', superseded_at = NOW() WHERE id = $1", [id]);
      const cert = await insertCertificate(db, {
        enrolment, templateId, issueType: "reissue", reason, actor, replaces: id, awardedAt: old.awarded_at,
        expiresAt: expiresAt === undefined ? old.expires_at : expiresAt,
      });
      await audit(db, {
        actor, action: "certificate.reissued", entityType: "certificate", entityId: cert.id,
        before: certAudit(old), after: certAudit(cert), ctx,
      });
      // A reissue is the renewal: close the student's open renewal request.
      await db.query(
        `UPDATE certificate_renewal_requests SET status = 'closed', outcome = 'renewed', closed_at = NOW(), closed_by = $2
         WHERE certificate_id = $1 AND status = 'open'`,
        [id, actor.id]
      );
      await queueIssuedEmail(db, cert);
      return cert;
    })
  );
}

async function revoke(actor, id, reason, ctx) {
  return toCertificate(
    await withTransaction(async (db) => {
      const before = (await db.query("SELECT * FROM certificates WHERE id = $1 FOR UPDATE", [id])).rows[0];
      if (!before) throw notFound("Certificate not found");
      if (before.status === "revoked") throw conflict("ALREADY_REVOKED", "This certificate is already revoked");
      if (before.status === "superseded") throw conflict("NOT_CURRENT", "This certificate was replaced; revoke the current one instead");
      await db.query(
        "UPDATE certificates SET status = 'revoked', revoked_at = NOW(), revoked_by = $2, revoke_reason = $3 WHERE id = $1",
        [id, actor.id, reason]
      );
      const after = await findCertificate(db, id);
      await audit(db, { actor, action: "certificate.revoked", entityType: "certificate", entityId: id, before: certAudit(before), after: certAudit(after), ctx });
      await notify.certificateRevoked(db, after);
      return after;
    })
  );
}

const STATUS_LABEL = { active: "Valid", expired: "Expired", revoked: "Revoked", superseded: "Replaced" };
const ISSUE_LABEL = { automatic: "Automatic", manual: "Manual", reissue: "Reissue" };

async function exportCertificates(actor, { sort, ...filters }, ctx) {
  const { whereSql, values } = buildFilters(filters);
  values.push(EXPORT_LIMIT);
  const { rows } = await query(`${SELECT_SQL} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, k.id LIMIT $${values.length}`, values);
  await audit({ query }, { actor, action: "certificate.exported", entityType: "certificate", entityId: null, after: { filters, rows: rows.length }, ctx });
  const header = [
    "Certificate ID", "Status", "Student", "Email", "Course", "Credential", "Awarded", "Issued", "Expires",
    "Issued how", "Override", "Reason", "Issued by", "Replaces", "Replaced by", "Revoked", "Revoke reason",
  ];
  const lines = rows.map((r) => [
    r.number, STATUS_LABEL[displayStatus(r)], r.content.studentName, r.email, r.course_title ?? r.course_slug,
    r.content.credentialName, r.awarded_at, r.issued_at, r.expires_at, ISSUE_LABEL[r.issue_type], r.override ? "yes" : "no",
    r.issue_reason, fullName(r.issued_by_first, r.issued_by_last), r.replaces_number, r.replaced_by_number,
    r.revoked_at, r.revoke_reason,
  ]);
  return toCsv([header, ...lines]);
}

// ---------------------------------------------------------------------------
// Students

function toStudentCertificate(r) {
  const status = displayStatus(r);
  return {
    id: r.id,
    number: r.number,
    status,
    course: { id: r.course_id, title: r.course_title ?? r.course_slug },
    studentName: r.content.studentName,
    credentialName: r.content.credentialName,
    awardedAt: r.awarded_at,
    issuedAt: r.issued_at,
    expiresAt: r.expires_at,
    verifyUrl: r.content.verifyUrl,
    canDownload: status === "active" || status === "expired",
    revokedAt: r.revoked_at,
    // Renewal can be asked for when the certificate has an expiry date and is still current
    // (studentCertificate turns this off when the course offers renewal options instead).
    canRequestRenewal: Boolean(r.expires_at) && r.status === "active" && !r.renewal_id,
    renewalRequestedAt: r.renewal_requested_at ?? null,
  };
}

/** A student's certificate with its renewal options and the renewal in progress, if any. */
async function studentCertificate(db, r, lang) {
  const out = toStudentCertificate(r);
  const renewalInfo = await renewal.renewalForStudent(db, r, lang);
  const hasOptions = Boolean(renewalInfo && (renewalInfo.options.length || renewalInfo.current));
  return {
    ...out,
    renewal: hasOptions ? renewalInfo : null,
    canRequestRenewal: out.canRequestRenewal && !hasOptions,
  };
}

async function studentCertificates(db, rows, userId) {
  const lang = await userLanguage(db, userId);
  const out = [];
  for (const r of rows) out.push(await studentCertificate(db, r, lang));
  return out;
}

/** Starts renewing a certificate with one of its options (see renewal.js). */
async function startRenewal(userId, id, { optionId }, ctx) {
  await renewal.startRenewal(userId, id, optionId, ctx);
  const db = { query };
  const row = await findCertificate(db, id);
  // A renewal completed at once leaves the old certificate replaced: return the new one.
  const current = row.status === "superseded"
    ? (await db.query(`${SELECT_SQL} WHERE k.replaces_id = $1`, [id])).rows[0]
    : row;
  return studentCertificate(db, current, await userLanguage(db, userId));
}

async function cancelRenewal(userId, id, ctx) {
  await renewal.cancelRenewal(userId, id, ctx);
  const db = { query };
  return studentCertificate(db, await findCertificate(db, id), await userLanguage(db, userId));
}

/** The student's certificates (replaced ones are left out; their replacement is listed). */
async function listMine(userId) {
  const { rows } = await query(`${SELECT_SQL} WHERE k.user_id = $1 AND k.status <> 'superseded' ORDER BY k.issued_at DESC`, [userId]);
  return { data: await studentCertificates({ query }, rows, userId) };
}

/** Certificate status of one of the student's courses: requirements and the certificate if any. */
async function courseCertificateForStudent(userId, courseId) {
  const found = (await query("SELECT * FROM enrolments WHERE user_id = $1 AND course_id = $2", [userId, courseId])).rows[0];
  if (!found) throw new AppError(403, "NOT_ENROLLED", "You are not enrolled in this course");
  const enrolment = await caughtUp(found);
  const { rows } = await query(
    `${SELECT_SQL} WHERE k.user_id = $1 AND k.course_id = $2 AND k.status <> 'superseded' ORDER BY k.issued_at DESC LIMIT 1`,
    [userId, courseId]
  );
  const eligibility = await eligibilityFor({ query }, enrolment);
  return {
    eligibility: {
      certificatesEnabled: eligibility.certificatesEnabled,
      lessonsComplete: eligibility.lessonsComplete,
      requiredAssessments: eligibility.requiredAssessments,
      eligible: eligibility.eligible,
    },
    certificate: rows[0] ? (await studentCertificates({ query }, rows, userId))[0] : null,
  };
}

async function pdfForStudent(userId, id) {
  const row = await findCertificate({ query }, id);
  if (!row || row.user_id !== userId || row.status === "superseded") throw notFound("Certificate not found");
  if (row.status === "revoked") throw new AppError(403, "CERTIFICATE_REVOKED", "This certificate was revoked");
  return { number: row.number, pdf: await renderCertificatePdf(pdfInput(row)) };
}

// ---------------------------------------------------------------------------
// Public verification

/** What anyone may see about a certificate number: enough to confirm it, nothing more. */
async function verify(number) {
  const normalised = number.trim().toUpperCase();
  const row = (await query(`${SELECT_SQL} WHERE k.number = $1`, [normalised])).rows[0];
  if (!row) throw new AppError(404, "CERTIFICATE_NOT_FOUND", "No certificate has this ID. Check it and try again.");
  const status = displayStatus(row);
  return {
    number: row.number,
    status: { active: "valid", expired: "expired", revoked: "revoked", superseded: "replaced" }[status],
    studentName: row.content.studentName,
    credentialName: row.content.credentialName,
    courseTitle: row.content.courseTitle,
    awardedAt: row.awarded_at,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    replacedBy: row.replaced_by_number ?? null,
  };
}

// ---------------------------------------------------------------------------
// Renewal requests (students ask from the link in an expiry reminder)

async function requestRenewal(userId, id, { note }, ctx) {
  return withTransaction(async (db) => {
    const cert = (await db.query("SELECT * FROM certificates WHERE id = $1 FOR UPDATE", [id])).rows[0];
    if (!cert || cert.user_id !== userId || cert.status === "superseded") throw notFound("Certificate not found");
    if (cert.status === "revoked") throw new AppError(403, "CERTIFICATE_REVOKED", "This certificate was revoked");
    if (!cert.expires_at) throw conflict("NO_EXPIRY", "This certificate doesn't expire, so it doesn't need renewing");
    const open = (await db.query("SELECT 1 FROM certificate_renewal_requests WHERE certificate_id = $1 AND status = 'open'", [id])).rows[0];
    if (open) throw conflict("RENEWAL_REQUESTED", "You have already asked to renew this certificate. The team will contact you.");
    const { rows } = await db.query(
      "INSERT INTO certificate_renewal_requests (certificate_id, user_id, note) VALUES ($1, $2, $3) RETURNING id",
      [id, userId, note ?? null]
    );
    await audit(db, {
      actor: { id: userId, role: "student" }, action: "certificate.renewal_requested", entityType: "certificate", entityId: id,
      after: { requestId: rows[0].id, note: note ?? null }, ctx,
    });
    return studentCertificate(db, await findCertificate(db, id), await userLanguage(db, userId));
  });
}

/** Closes a student's renewal request without reissuing (e.g. they were told how to renew). */
async function dismissRenewal(actor, id, { note }, ctx) {
  return withTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE certificate_renewal_requests SET status = 'closed', outcome = 'dismissed', closed_at = NOW(), closed_by = $2, close_note = $3
       WHERE certificate_id = $1 AND status = 'open' RETURNING id`,
      [id, actor.id, note ?? null]
    );
    if (!rows[0]) {
      if (!(await findCertificate(db, id))) throw notFound("Certificate not found");
      throw conflict("NO_RENEWAL_REQUEST", "There is no open renewal request for this certificate");
    }
    await audit(db, {
      actor, action: "certificate.renewal_dismissed", entityType: "certificate", entityId: id,
      after: { requestId: rows[0].id, note: note ?? null }, ctx,
    });
    return toCertificate(await findCertificate(db, id));
  });
}

module.exports = {
  requestRenewal, dismissRenewal, startRenewal, cancelRenewal, renewCertificate,
  listTemplates, getTemplate, createTemplate, updateTemplate, deleteTemplate, previewTemplate,
  getCourseSettings, saveCourseSettings,
  issueIfEligible, issueAfterPass,
  listCertificates, getCertificate, certificatePdf, enrolmentCertificate, exportCertificates,
  issueManually, reissue, revoke,
  listMine, courseCertificateForStudent, pdfForStudent,
  verify,
};
