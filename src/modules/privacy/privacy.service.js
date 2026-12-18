// Personal data: a copy of everything stored about a student (students download it from
// their account; staff can download it for a data request), and closing an account on
// request by replacing the personal details (anonymising).
//
// Anonymising keeps the records the business must keep (enrolments, attempts, payments,
// orders, certificates) but removes who they belong to: name, email, phone, photo, sign-ins,
// consents, support conversations and the text of emails sent. Certificates keep the name
// printed on them, so anyone can still verify a certificate they were shown.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { badRequest, notFound } = require("../../lib/errors");
const media = require("../media/media.service");

const COURSE_TITLE = `COALESCE((SELECT title FROM course_translations ct WHERE ct.course_id = c.id
  AND ct.language_code = c.fallback_language_code), c.slug)`;

/** Everything stored about a user, as plain JSON (no internal ids of other people). */
async function exportUserData(userId) {
  const one = async (sql) => (await query(sql, [userId])).rows;
  const [user] = await one(
    `SELECT u.id, u.email, u.first_name AS "firstName", u.last_name AS "lastName", u.phone, u.status,
            u.country_code AS country, u.profession, u.profession_other AS "professionOther",
            r.name AS role, u.email_verified_at AS "emailVerifiedAt", u.last_login_at AS "lastLoginAt",
            u.created_at AS "createdAt"
     FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`
  );
  if (!user) throw notFound("User not found");
  const [preferences] = await one(
    `SELECT language_code AS "languageCode", timezone AS "timeZone", email_course_updates AS "emailCourseUpdates",
            email_assessment_reminders AS "emailAssessmentReminders", email_certification_notices AS "emailCertificationNotices",
            email_new_courses AS "emailNewCourses", email_learning_progress AS "emailLearningProgress",
            email_notifications AS "emailNotifications"
     FROM user_preferences WHERE user_id = $1`
  ).catch(() => [null]);
  const data = {
    exportedAt: new Date().toISOString(),
    about: "Everything 3D Golf Decoded stores about your account. Dates are in UTC.",
    profile: user,
    preferences: preferences ?? null,
    consents: await one(
      `SELECT consent_type AS type, version, granted, created_at AS "recordedAt", ip_address AS "ipAddress"
       FROM user_consents WHERE user_id = $1 ORDER BY created_at`
    ),
    devices: await one(
      `SELECT user_agent AS "device", ip_address AS "ipAddress", created_at AS "signedInAt", last_used_at AS "lastUsedAt",
              revoked_at AS "signedOutAt"
       FROM user_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`
    ).catch(() => []),
    enrolments: await one(
      `SELECT ${COURSE_TITLE} AS course, e.granted_at AS "grantedAt", e.expires_at AS "expiresAt",
              e.completed_at AS "completedAt", e.last_accessed_at AS "lastAccessedAt", e.revoked_at AS "revokedAt",
              (SELECT COUNT(*)::int FROM lesson_progress lp WHERE lp.enrolment_id = e.id AND lp.completed_at IS NOT NULL) AS "lessonsCompleted"
       FROM enrolments e JOIN courses c ON c.id = e.course_id WHERE e.user_id = $1 ORDER BY e.granted_at`
    ),
    assessmentAttempts: await one(
      // Scores only once the student may see them (results held back until released are left out).
      `SELECT a.title AS assessment, t.status,
              CASE WHEN t.status = 'graded' AND (a.result_visibility <> 'none' OR t.results_released_at IS NOT NULL)
                   THEN t.score_percent END AS "scorePercent",
              CASE WHEN t.status = 'graded' AND (a.result_visibility <> 'none' OR t.results_released_at IS NOT NULL)
                   THEN t.passed END AS passed,
              t.started_at AS "startedAt", t.submitted_at AS "submittedAt"
       FROM assessment_attempts t JOIN assessments a ON a.id = t.assessment_id WHERE t.user_id = $1 ORDER BY t.started_at`
    ).catch(() => []),
    certificates: await one(
      `SELECT number, content->>'credentialName' AS credential, status, issued_at AS "issuedAt", expires_at AS "expiresAt",
              revoked_at AS "revokedAt"
       FROM certificates WHERE user_id = $1 ORDER BY issued_at`
    ),
    certificateRenewals: await one(
      `SELECT k.number AS certificate, r.option_title AS option, r.status, r.started_at AS "startedAt",
              r.completed_at AS "completedAt", r.cancelled_at AS "cancelledAt"
       FROM certificate_renewals r JOIN certificates k ON k.id = r.certificate_id WHERE r.user_id = $1 ORDER BY r.started_at`
    ).catch(() => []),
    payments: await one(
      `SELECT ${COURSE_TITLE} AS course, p.purpose, p.method, p.amount_minor AS "amountMinor", p.currency,
              p.paid_at AS "paidAt", p.voided_at AS "voidedAt"
       FROM payments p JOIN courses c ON c.id = p.course_id WHERE p.user_id = $1 ORDER BY p.paid_at`
    ),
    orders: await one(
      `SELECT number, status, currency, total_minor AS "totalMinor", refunded_minor AS "refundedMinor",
              coupon_code AS "couponCode", paid_at AS "paidAt", created_at AS "createdAt"
       FROM orders WHERE user_id = $1 ORDER BY created_at`
    ),
    supportRequests: await one(
      `SELECT t.number, t.subject, t.category, t.status, t.created_at AS "createdAt",
              COALESCE((SELECT json_agg(json_build_object('from', CASE WHEN m.from_staff THEN '3D Golf team' ELSE 'you' END,
                          'message', m.body, 'sentAt', m.created_at) ORDER BY m.created_at)
                        FROM support_messages m WHERE m.ticket_id = t.id AND NOT m.internal), '[]') AS messages
       FROM support_tickets t WHERE t.user_id = $1 ORDER BY t.created_at`
    ),
    emailsSent: await one(
      `SELECT template_key AS type, subject, status, created_at AS "createdAt", sent_at AS "sentAt"
       FROM notifications WHERE user_id = $1 AND NOT is_test ORDER BY created_at DESC LIMIT 500`
    ),
  };
  return data;
}

/** Records that a copy was downloaded (by the student or by staff). */
async function auditExport(actor, userId, ctx) {
  await audit({ query }, {
    actor, action: "user.data_exported", entityType: "user", entityId: userId,
    after: { by: actor.id === userId ? "self" : "staff" }, ctx,
  });
}

/**
 * Closes a student's account on request: personal details are replaced and they are signed
 * out everywhere. Can't be undone. Staff accounts are deactivated instead.
 */
async function anonymiseUser(actor, userId, { reason, ticketId }, ctx) {
  const files = await withTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT u.id, u.email, u.first_name, u.last_name, u.anonymised_at, u.avatar_asset_id, r.name AS role
       FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 FOR UPDATE OF u`,
      [userId]
    );
    const u = rows[0];
    if (!u) throw notFound("User not found");
    if (u.role !== "student") throw badRequest("NOT_A_STUDENT", "Only student accounts can be anonymised. Deactivate staff accounts instead.");
    if (u.anonymised_at) throw badRequest("ALREADY_ANONYMISED", "This account has already been anonymised");

    const short = userId.slice(0, 8);
    await db.query(
      `UPDATE users SET email = $2, first_name = 'Deleted', last_name = 'user', phone = NULL, avatar_asset_id = NULL,
         profession_other = NULL,
         password_hash = NULL, status = 'inactive', anonymised_at = NOW()
       WHERE id = $1`,
      [userId, `deleted-${short}@deleted.invalid`]
    );
    await db.query("UPDATE user_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
    await db.query("DELETE FROM user_tokens WHERE user_id = $1", [userId]);
    await db.query("UPDATE user_consents SET ip_address = NULL, user_agent = NULL WHERE user_id = $1", [userId]);
    // Keep the data request itself (as a record), without the conversation; delete the rest.
    await db.query("DELETE FROM support_tickets WHERE user_id = $1 AND id IS DISTINCT FROM $2", [userId, ticketId ?? null]);
    if (ticketId) {
      await db.query("DELETE FROM support_messages WHERE ticket_id = $1", [ticketId]);
      await db.query(
        `INSERT INTO support_messages (ticket_id, author_id, from_staff, internal, body)
         VALUES ($1, $2, TRUE, TRUE, 'The account was anonymised and this conversation was deleted.')`,
        [ticketId, actor.id]
      );
      await db.query("UPDATE support_tickets SET status = 'resolved', resolved_at = NOW(), subject = 'Account deletion' WHERE id = $1", [ticketId]);
    }
    await db.query(
      `UPDATE notifications SET to_email = $2, body = NULL, subject = '(removed)'
       WHERE user_id = $1 AND status NOT IN ('queued', 'sending')`,
      [userId, `deleted-${short}@deleted.invalid`]
    );
    await db.query("UPDATE notifications SET status = 'cancelled', body = NULL WHERE user_id = $1 AND status IN ('queued', 'sending')", [userId]);
    await audit(db, {
      actor, action: "user.anonymised", entityType: "user", entityId: userId,
      // No personal details in the log: that is what was removed.
      after: { reason: reason ?? null, ticketId: ticketId ?? null }, ctx,
    });
    // Photos and videos uploaded as assessment evidence show the person: delete them too.
    // The answers keep their marks; the files are simply gone.
    const evidence = await db.query("SELECT id FROM media_assets WHERE uploaded_by = $1 AND purpose = 'evidence'", [userId]);
    return [u.avatar_asset_id, ...evidence.rows.map((r) => r.id)].filter(Boolean);
  });
  for (const id of files) await media.purgeAsset(id).catch(() => {});
}

module.exports = { exportUserData, auditExport, anonymiseUser };
