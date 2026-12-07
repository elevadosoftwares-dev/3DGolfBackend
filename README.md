# 3D Golf LMS – Backend API

Node.js (Express 5) + PostgreSQL API serving both the **admin panel** (admins, instructors and custom staff roles) and the **student portal**.

## Setup

Requirements: Node.js 20+, PostgreSQL 13+.

```bash
npm install
cp .env.example .env        # then fill in DB credentials and JWT_ACCESS_SECRET
# the database (DB_NAME) is created by db:migrate if it does not exist
npm run db:migrate          # creates the database if missing, then creates/updates tables
npm run db:seed             # languages, roles, permissions, first admin (SEED_ADMIN_*)
npm run dev                 # start with auto-reload (or: npm start)
```

`npm run db:migrate` and `npm run db:seed` are safe to run repeatedly. Add schema changes as new numbered files in `db/migrations/` (e.g. `002_courses.sql`); never edit a migration that has already run.

With `MAIL_TRANSPORT=console`, emails (verification, reset, invitation links) are printed to the terminal instead of being sent. Emails go through a queue with retries; see **Notifications (Phase 7)**.

Uploaded files (videos, PDFs, captions, images) are stored in `STORAGE_LOCAL_DIR` (default `./storage`, git-ignored). Back this folder up together with the database. Set `MEDIA_URL_SECRET` to a long random string and `API_PUBLIC_URL` to the address the browsers use to reach the API: media links are built from it.

## Project layout

```
db/migrations/        SQL migrations, applied in filename order
scripts/              migrate.js, seed.js, notifications-run.js (reminders + send queue, for a scheduler)
src/config/           env validation, database pool
src/lib/              shared helpers (errors, tokens, passwords, emails, audit, permissions,
                      storage, file type detection, signed media URLs)
src/middleware/       authenticate, authorize, validate, rate limit, uploads, error handler
src/modules/<name>/   one folder per feature: routes + service
                      (assessments/engine.js holds the pure grading and retake rules)
```

## API documentation (Postman)

- `postman/3DG-LMS-API.postman_collection.json`: import into the Postman app (**Import → File**). Every request documents its inputs, and examples are real captured responses.
- `postman/collections/`: the same collection in Postman's v3 Git-friendly format (`Public`, `Student portal`, `Admin portal`). This is the copy to edit; lint with `postman collection lint postman/collections`.
- `postman/environments/Local.environment.yaml`: sets `baseUrl` to `http://localhost:3000`.

Run **Login** in either portal folder first; it saves the tokens the other requests use.

## API overview

| Prefix | Who | Auth |
|---|---|---|
| `/api/public` | Anyone | None |
| `/api/app` | Students | Bearer token from `/api/app/auth/login` |
| `/api/admin` | Staff (every role except `student`) | Bearer token from `/api/admin/auth/login` |

### Auth — `/api/app/auth` and `/api/admin/auth`
| Method | Path | Notes |
|---|---|---|
| POST | `/register` | Student portal only. Sends a verification email. |
| POST | `/verify-email` | `{ token }` |
| POST | `/resend-verification` | Student portal only |
| POST | `/login` | Returns `accessToken` (15 min), `refreshToken` (30 days), `user` |
| POST | `/refresh` | `{ refreshToken }` → new pair. The old refresh token stops working. |
| POST | `/logout` | Ends the current session |
| POST | `/forgot-password`, `/reset-password` | Reset ends all sessions |
| POST | `/accept-invite` | Invited users set their first password |
| POST | `/confirm-email-change` | `{ token }` from the new address |

### Own account — `/api/app/me` and `/api/admin/me`
`GET /`, `PATCH /` (name, phone), `POST|DELETE /avatar` (profile photo, multipart field `file`), `POST /change-password`, `POST /change-email`, `GET|PATCH /preferences` (language, time zone, captions, email opt-ins), `GET /sessions`, `DELETE /sessions/:id`, `POST /sessions/revoke-others`, `GET|POST /consents`.

### Admin — `/api/admin`
| Method | Path | Permission |
|---|---|---|
| GET | `/users?q=&role=&status=&sort=&page=&pageSize=` | `users.read` |
| GET | `/users/:id` | `users.read` |
| POST | `/users` | `users.manage` – invites a user by email |
| PATCH | `/users/:id` | `users.manage` |
| POST | `/users/:id/activate`, `/deactivate` | `users.manage` |
| POST | `/users/:id/resend-invite`, `/send-password-reset`, `/revoke-sessions` | `users.manage` |
| GET | `/dashboard?days=7\|30\|90&tz=` | any staff; each section is `null` without its permission |
| GET | `/roles`, `/roles/areas`, `/roles/permissions`, `/roles/:name` | `users.read` |
| POST, PATCH, PUT, DELETE | `POST /roles`, `PATCH /roles/:name` (rename), `PUT /roles/:name/permissions`, `DELETE /roles/:name?moveTo=` | `roles.manage` |
| GET | `/audit-logs?actorId=&action=&entityType=&entityId=&from=&to=` | `audit.read` |
| GET, POST, PATCH, DELETE | `/languages`, `/languages/:code`, `POST /languages/:code/make-default` | read: `courses.read`; write: `languages.manage` |
| GET, POST, PATCH, DELETE | `/media`, `/media/:id` (upload = multipart field `file`, plus `languageCode` / `folderId`; list filters `kind`, `q`, `language`, `folderId`, `usableIn`; PATCH renames and/or moves) | read: `courses.read`; write: `courses.manage` |
| GET, POST, PATCH, DELETE | `/media/folders`, `/media/folders/:id` (library tree with counts; create, rename, delete empty folders) | read: `courses.read`; write: `courses.manage` |
| GET, POST, PATCH, DELETE | `/courses`, `/courses/:id`, plus `/translations/:lang`, `/prices`, `/duplicate`, `/modules…`, `/lessons…` | read: `courses.read`; write: `courses.manage` |
| GET | `/courses/:id/preview?language=`, `/versions`, `/versions/:versionId`, `/live?language=` | `courses.read` |
| POST | `/courses/:id/publish`, `/unpublish`, `/archive`, `/restore` | `courses.publish` |
| all | `/pages…`, `/faqs…` | `pages.manage` |
| GET | `/users/export?q=&role=&status=&sort=` (CSV) | `users.read` |
| GET | `/enrolments?q=&courseId=&userId=&status=&payment=&sort=&page=&pageSize=`, `/enrolments/:id`, `/enrolments/export` (CSV) | `enrolments.read` |
| POST | `/enrolments`, `/enrolments/:id/extend`, `/revoke`, `/restore` | `enrolments.manage` (enrolling with a `payment` also needs `payments.manage`) |
| GET | `/question-banks?q=&courseId=`, `/question-banks/:id` | `assessments.read` |
| POST, PATCH, DELETE | `/question-banks`, `/question-banks/:id`, `/question-banks/:id/questions[/:questionId]`, `PUT /question-banks/:id/questions/order` | `assessments.manage` |
| GET | `/assessments?q=&courseId=&status=`, `/assessments/:id`, `/:id/eligibility?userId=`, `/:id/retake-grants` | `assessments.read` |
| POST, PATCH, PUT, DELETE | `/assessments`, `/assessments/:id`, `PUT /:id/questions`, `POST /:id/publish`, `/unpublish`, `/archive` | `assessments.manage` |
| POST | `/assessments/:id/retake-grants`, `/:id/retake-grants/:grantId/revoke` | `retakes.override` |
| GET | `/attempts?status=&assessmentId=&userId=&courseId=&q=&sort=`, `/attempts/:id` | `assessments.read` |
| POST | `/attempts/:id/grade`, `/attempts/:id/release`, `/assessments/:id/release-results` | `assessments.grade` |
| GET | `/payments?q=&purpose=&method=&status=&courseId=&userId=&enrolmentId=&assessmentId=&from=&to=&sort=`, `/payments/:id`, `/payments/export` (CSV) | `payments.read` |
| POST | `/payments`, `/payments/:id/void` | `payments.manage` |
| GET | `/orders?q=&status=&from=&to=`, `/orders/:id`, `/coupons`, `/coupons/:id` | `payments.read` |
| POST, PATCH, DELETE | `/orders/:id/refund`, `/coupons`, `/coupons/:id` | `payments.manage` |
| GET | `/certificate-templates`, `/certificate-templates/:id`, `/:id/preview` (PDF), `/courses/:courseId/certificate-settings` | `certificates.read` |
| POST, PATCH, DELETE, PUT | `/certificate-templates`, `/certificate-templates/:id`, `PUT /courses/:courseId/certificate-settings` | `certificates.templates` |
| GET | `/certificates?q=&courseId=&userId=&enrolmentId=&status=&issueType=&override=&from=&to=&sort=`, `/certificates/:id`, `/:id/pdf`, `/certificates/export` (CSV), `/certificates/eligibility?enrolmentId=` | `certificates.read` |
| POST | `/certificates` (manual issue), `/certificates/:id/reissue` | `certificates.issue` |
| POST | `/certificates/:id/revoke` | `certificates.revoke` |
| POST | `/certificates/:id/renewal-request/dismiss` | `certificates.issue` |
| GET | `/email-templates`, `/email-templates/:key`, `POST /email-templates/:key/preview`, `/notification-settings` | `notifications.read` |
| PUT, DELETE, PATCH, POST | `PUT/DELETE /email-templates/:key/translations/:lang`, `PATCH /email-templates/:key` (`enabled`), `POST /email-templates/:key/test`, `PUT /notification-settings` | `notifications.manage` |
| GET | `/notifications?q=&status=&templateKey=&category=&userId=&relatedType=&relatedId=&from=&to=`, `/notifications/summary`, `/notifications/:id`, `/notifications/export` (CSV) | `notifications.read` |
| POST | `/notifications/:id/retry`, `/notifications/:id/cancel`, `/notifications/retry-failed`, `/notifications/run` | `notifications.manage` |
| GET, POST, DELETE | `/courses/:courseId/announcements`, `/courses/:courseId/announcements/:id` | `announcements.manage` |

Student portal (`/api/app/courses`, students only): `GET /` my courses with progress, `GET /:courseId` the published course with per-lesson progress and the resume point, `GET /:courseId/lessons/:lessonId` one lesson (sets the resume point), `PUT /:courseId/lessons/:lessonId/progress` `{ positionSeconds?, durationSeconds?, completed? }`.

Student assessments (students only): `GET /api/app/courses/:courseId/assessments` (each with `eligibility` and best result), `GET /api/app/courses/:courseId/assessments/:assessmentId`, `POST …/:assessmentId/attempts` (start, or resume the open attempt), `GET /api/app/attempts/:id`, `PUT /api/app/attempts/:id/answers/:questionId` `{ optionIds? , text? }`, `POST /api/app/attempts/:id/submit`.

Student certificates (students only): `GET /api/app/certificates`, `GET /api/app/certificates/:id/pdf`, `GET /api/app/courses/:courseId/certificate` (requirements and the certificate), `POST /api/app/certificates/:id/renewal-request` `{ note? }`.

Student announcements (students only): `GET /api/app/courses/:courseId/announcements`.

Student store (students only): `POST /api/app/checkout/quote` and `POST /api/app/checkout` `{ courseIds, currency, couponCode?, language? }`, `GET /api/app/orders`, `GET /api/app/orders/:id`, `GET /api/app/orders/:id/receipt` (PDF).

Public (no login): `GET /api/public/catalog?language=&q=&currency=`, `GET /api/public/catalog/:slug`, `GET /api/public/catalog/:slug/preview/:lessonId` (free preview lessons), `POST /api/webhooks/stripe` (Stripe only, signed), `GET /api/public/pages/:slug?language=`, `GET /api/public/faqs?language=`, `GET /api/public/certificates/:number` (verification, 60 per IP per 15 min), and `GET /api/media/:id?exp=&dl=&sig=` (signed file links that the API puts in responses).

## Roles and permissions

- **Built-in roles.** `admin` always has full access (its permissions can't be changed). `instructor` is a staff role with editable permissions. `student` uses the student app only; admin-panel permissions can't be given to it (`STUDENT_ROLE_FIXED`).
- **Custom roles.** Staff with `roles.manage` can create staff roles (`POST /roles`, empty, from a copy of another role, or with a permission list), rename them (`PATCH`, changes `label`/`description`; the `name` key never changes), and delete them (`DELETE`; anyone with the role must be moved with `?moveTo=` to another staff role, otherwise `409 ROLE_IN_USE`). Built-in roles can be renamed but not deleted. Every role except `student` signs in to the admin panel (`isStaffRole` in `src/middleware/authorize.js`).
- **Access areas.** `AREAS` in `src/lib/permissions.js` groups the permission keys into areas (Courses & content, Enrolments, Assessments, Payments, Certificates, Emails, Website pages & FAQs, Users & roles, Platform settings, Audit log, plus Reports and Support tickets, which are marked `available: false` until those features exist). Each area has cumulative levels (No access / View only / Can edit / Full access, or e.g. Can grade, Can issue) and optional extras (`announcements.manage`, `retakes.override`). `GET /roles/areas` returns them for the editor. Permissions that need another one (`IMPLIES`, e.g. `courses.manage` → `courses.read`) are added automatically when saving.
- **No escalation.** Admins may do anything. Anyone else: can't change their own role (`OWN_ROLE`), can only give or take away permissions they have themselves (`PERMISSION_NOT_HELD`), can only invite, edit or assign people to roles whose permissions they all have (`ROLE_TOO_POWERFUL`), and can't give or move people to the admin role. Only admins can create, edit or deactivate admin accounts.
- **Changes apply straight away** to everyone with the role (the permission cache is cleared on change; other API processes, e.g. several iisnode workers, pick it up within a minute). Role creates, renames, permission changes and deletes are in the audit log (`role.created`, `role.updated`, `role.permissions_updated`, `role.deleted`).
- **Seeding.** `npm run db:seed` gives the default permissions only to a role or permission that is new, so permissions staff switched off stay off after a re-seed.
- User responses include `roleLabel` (the role's display name) next to `role` (the key).

## Dashboard

`GET /api/admin/dashboard?days=30&tz=Europe/London` returns the admin home page figures for the last 7, 30 or 90 days, each compared with the period before, and daily series in the caller's time zone. Sections: `courses`, `students`, `enrolments` (with `series` and `topCourses`), `assessments` (pass rate, answers to mark), `payments` (totals per currency, series for the main currency; voided payments excluded), `certificates`, `emails` (failed, waiting, sent) and `activity` (latest audit entries). Any staff member may call it; each section is `null` when the caller lacks the permission it needs (`courses.read`, `users.read` or `enrolments.read`, `enrolments.read`, `assessments.read`, `payments.read`, `certificates.read`, `notifications.read`, `audit.read`).

After pulling the roles and dashboard update, run `npm run db:migrate` (migration `008_roles.sql`: role display names) and `npm run db:seed`, then restart the API (on IIS, recycle the app pool or touch `web.config`).

## Courses and content (Phase 2)

- **Structure is shared, content is per language.** Courses have modules, modules have lessons (`video`, `document` = PDF, `text`). Titles, text, the video or PDF, resources and captions are stored per language in `*_translations` tables.
- **Drafts and versions.** Admins edit a draft. Publishing a language writes an immutable snapshot to `course_versions` (blocked from updates and deletes by a trigger) and points `course_live_versions` at it. Students only ever read snapshots, so draft edits never reach them until the next publish, and old versions stay available for results that refer to them.
- **Fallback.** Untranslated modules and lessons use the course's fallback language's *published* content. Students whose language isn't published get the fallback language.
- **Files.** Upload types are detected from file content (MP4/MOV/WebM, PDF, WebVTT, PNG/JPEG/WebP) with per-type size limits. Files are served from `/api/media/:id` through HMAC-signed links that expire (`MEDIA_URL_TTL_MINUTES`) and support range requests for video seeking. Only the API itself and the app origins (`CORS_ORIGINS`, `ADMIN_APP_URL`, `USER_APP_URL`) may show these files in a frame (`frame-ancestors`), so the apps can embed PDFs. Files used by a draft or any published version cannot be deleted (foreign keys with `ON DELETE RESTRICT`).
- **Completion catch-up.** When a lesson is removed and the course republished, students who had done every remaining lesson are marked complete (and get their certificate if eligible) on publish, and again whenever their course or certificate status is read.
- **Storage drivers.** Only `local` exists. To move to S3 or Cloudflare R2, add a driver in `src/lib/storage.js` and serve those files via presigned URLs instead of streaming them.

## Media library by language

Each language has its own videos and files, so the library is filed by language:

- **Places.** Every file has a `language_code` (its language's library) or none (**Shared**: logos, diagrams, course covers, anything for every language). The languages list is the top level of the library; it isn't stored as folders.
- **Folders** (`media_folders`) sit inside a place, nest up to 5 levels, and keep their place's language (it never changes). Names are unique ignoring case among siblings. Only empty folders can be deleted (`FOLDER_NOT_EMPTY`).
- **Lesson rule.** A lesson's video, PDF and resources must be in the lesson's language or Shared; caption files must be in the subtitle language or Shared (`WRONG_LANGUAGE`). Course covers and certificate images can use any file.
- **Moving.** A file can be moved to another folder or language. Moving it into a different language is refused while draft lessons in another language use it (`ASSET_LANGUAGE_IN_USE`, `details.lessons`); moving to Shared is always allowed. Published versions keep their files and are not affected.
- **Pickers** call `GET /media?usableIn=<lesson language>`, which returns that language's files and Shared files.
- **Existing files.** Migration `009_media_folders.sql` puts each video, PDF and caption file that lessons of only one language use into that language; everything else (images, unused or multi-language files) stays in Shared.

After pulling this update, run `npm run db:migrate` (migration `009_media_folders.sql`) and restart the API (on IIS, recycle the app pool or touch `web.config`).

## Enrolments and progress (Phase 3)

- **One enrolment per student and course** (`enrolments`, unique on user + course). Status is derived, not stored: `revoked` when `revoked_at` is set, `expired` when `expires_at` has passed, otherwise `active`. Granting access again (after a revoke or expiry) reuses the same row, so progress is kept and repeated grants can't create duplicates.
- **Access duration.** When an admin enrols a student without an `expiresAt`, access lasts the course's `accessDurationDays` (none = no expiry). Admins can extend by days, set a date, remove the expiry, revoke (with a reason) and restore. Every change is in the audit log (`enrolment.*`).
- **Progress** is stored per lesson in `lesson_progress`, keyed by the lesson id. Lesson ids are the same in every published version and language, so progress survives republishing; each row also records the version the lesson was last studied in. Video lessons complete at 90% watched; text and PDF lessons are marked complete by the student. Completion is never undone. The enrolment gets `completed_at` when every lesson of the version the student is served is complete.
- **Resume point.** Opening a lesson stores it as the resume point; the course response returns `resume` (that lesson if unfinished, otherwise the next unfinished one) with the saved video position.
- **Archived courses** take no new enrolments. Students already enrolled keep access until their expiry. This is an assumption to confirm with the client.
- **Exports.** `GET /api/admin/enrolments/export` and `GET /api/admin/users/export` return CSV (UTF-8 with BOM for Excel, max 10,000 rows, formula-like cells escaped). Exports are audited.

After pulling Phase 3, run `npm run db:migrate && npm run db:seed`: the migration adds the tables and the seed adds the `enrolments.read` permission (admins get it automatically; give it to instructors under Roles if they should see progress).

## Assessments and retakes (Phase 4)

- **Question banks** (`question_banks`, `questions`, `question_options`) hold reusable questions: `single`, `multiple`, `true_false` and `text` (written, marked by a person). An **assessment** belongs to a course, optionally after a module, and lists questions from any bank (`assessment_questions`). A question used by an assessment can't be deleted.
- **Rules per assessment:** passing score, time limit, attempt limit, random draw (`questions_per_attempt`), shuffling of questions and options, unlock rule (`always`, or `after_lessons` of the module / whole course), result visibility, and retake rules (waiting period, retake window from the first fail, optional fee).
- **Attempts are permanent records.** Starting an attempt copies the questions served, their options, correct answers and points into `assessment_attempts.questions`, together with the passing score and result visibility in force. Editing a question or the settings later never changes a past result. A trigger blocks deleting attempts or answers, changing an attempt's questions, and changing answers after submission. Retakes are new attempts (`is_retake`), so every attempt keeps its own answers, score and timestamps.
- **Server-side timer.** `deadline_at` = start + time limit. Answers are accepted until 30 s after the deadline; an overdue attempt is submitted automatically (`timed_out`) the next time it, its assessment or the grading queue is read. One open attempt per student and assessment (unique index); starting again returns the open one.
- **Grading.** Choice questions are graded on submit: single and true/false need the right option, multiple choice needs exactly the right set (all-or-nothing). Attempts with non-empty written answers go to `pending_review` until someone with `assessments.grade` gives points (with an optional comment). Graded attempts can be re-marked; every grade is audited.
- **What students see** (`result_visibility`): `score` = score and pass/fail; `feedback` adds which answers were right, explanations and grader comments, but never the correct options; `answers` adds the correct options; `none` shows nothing until released. The student API never returns correct answers otherwise.
- **Retake eligibility** is calculated in `src/modules/assessments/engine.js` and returned to the app as `eligibility.status` (`available`, `retake_available`, `in_progress`, `awaiting_grading`, `passed`, `locked`, `no_attempts_left`, `waiting`, `deadline_passed`, `fee_required`, `no_access`, `unavailable`). Starting an attempt that isn't allowed returns 409 with that code and `details.eligibility`.
- **Overrides.** Someone with `retakes.override` can grant a student one extra attempt with a reason (`retake_grants`): it ignores the attempt limit and deadline, and optionally the waiting period and fee. It is used up when the attempt starts and recorded on it.
- **Retake fees** block the retake until staff record the fee as paid (see Payments) or an override waives it (`retake_fee_status` = `paid` or `waived`).
- **Access.** Starting an attempt needs current access to the course. Students whose access was revoked or expired can still see their past results.

After pulling Phase 4, run `npm run db:migrate && npm run db:seed`: the seed adds the `assessments.read` permission and gives it to instructors (who can already grade by default). Retake overrides (`retakes.override`) and assessment editing (`assessments.manage`) stay admin-only unless granted under Roles.

## Payments (Phase 5, manual)

There is no online payment yet. Staff record money received some other way (bank transfer, cash, card machine, cheque) or a free place, in `payments`:

- **Course payments** (`purpose = course`) belong to an enrolment. They can be recorded while enrolling (`POST /api/admin/enrolments` with `payment`) or later (`POST /api/admin/payments`). Several per enrolment are allowed (instalments). Recording a payment doesn't change access, and access doesn't need a payment: enrolment stays an admin decision.
- **Payment status of an enrolment** is derived from its non-voided course payments: `paid` (some money), `free` (only `complimentary`, amount 0), `unpaid` (none). It is returned as `payment` on enrolments, can be filtered (`?payment=`), and is in the enrolments CSV.
- **Retake fees** (`purpose = retake_fee`) are recorded for a student and an assessment that has a fee. Each payment pays for **one** retake: the next retake the student starts uses it (`used_attempt_id`; the attempt gets `retake_fee_status = paid` and `retake_payment_id`). It only pays the fee; the attempt limit, waiting period and retake deadline still apply. If an override also waives the fee, the override is used and the payment is kept for a later retake. Starting an attempt locks the payment row, so two parallel starts can't use one payment twice.
- **No edits or deletes.** A wrong payment is voided with a reason (`POST /payments/:id/void`). It stays visible as `voided` and stops counting. A retake fee whose retake has started can't be voided (`PAYMENT_USED`).
- **Amounts** are integers in minor units (pence) with a currency code. `amountMinor = 0` is allowed only with method `complimentary`, and the other way round. `paidAt` defaults to now and can't be in the future. The list returns `totals` per currency for all matching, non-voided payments.
- Every record, void and export is audited (`payment.recorded`, `payment.voided`, `payment.exported`). `payments.read` / `payments.manage` are admin-only unless granted under Roles.
- Online payments (see **Online store**) are `method = online` rows linked to their order (`order_id`; `order: { id, number }` in responses). They can't be voided (`PAID_ONLINE`): refund the order instead.

After pulling Phase 5, run `npm run db:migrate` (migration `005_payments.sql`).

## Online store (Stripe)

Students can buy courses online through Stripe Checkout (migration `009_store.sql`):

- **Catalogue.** Published courses with a price are listed at `/api/public/catalog`. Lessons marked **Free preview** (`lessons.is_preview`, `PATCH /api/admin/courses/:id/lessons/:lessonId { isPreview }`) can be watched before buying, once the course is published again.
- **Checkout.** The cart becomes a `pending` order and a Stripe Checkout Session. When Stripe confirms the payment (webhook, or the success page asking Stripe), the order is completed once, in one transaction: each course gets an enrolment (`source = purchase`; access is added to an active enrolment) and an `online` payment. A 100% coupon completes the order straight away (payments recorded as `complimentary`).
- **Coupons** (`/api/admin/coupons`): a percentage or a fixed amount in one currency, optionally limited to some courses, a date range, a number of uses, or first purchases only. A student can use each coupon once. Used coupons can't be deleted (`COUPON_USED`); switch them off.
- **Refunds** (`POST /api/admin/orders/:id/refund`, all or part). The money goes back through Stripe and the student is emailed. A full refund voids the order's payments; access is kept until staff revoke the enrolment.
- **Settings.** `STRIPE_SECRET_KEY` (without it the catalogue works but checkout answers `503 PAYMENTS_NOT_CONFIGURED`), `STRIPE_WEBHOOK_SECRET` (register `https://<API host>/api/webhooks/stripe` in Stripe for `checkout.session.*` and `charge.refunded`), `STRIPE_AUTOMATIC_TAX`. `GET /api/admin/orders` returns `online: { enabled, testMode }` so the admin panel can say when payments are off.
- **Test mode** (`PAYMENTS_TEST_MODE=true`, ignored in production): checkout marks orders paid without Stripe (`test_…` payment reference) and refunds of those orders are recorded without Stripe. Never use it on a live server.
- Emails: `order_paid` and `order_refunded` (category Payments). Audit: `order.created`, `order.paid`, `order.refund_requested`, `order.refunded`, `coupon.*`, `enrolment.purchased` / `extended` / `reactivated`.

After pulling the store, run `npm install` (adds `stripe`) and `npm run db:migrate` (migration `009_store.sql`), add the Stripe settings to `.env`, and restart the API.

## Certificates (Phase 6)

- **Templates** (`certificate_templates`) are reusable branding: heading, statement, footer, signatory, logo and signature (PNG/JPEG from the media library) and an accent colour.
- **Course settings** (`course_certificate_settings`): whether a course awards a certificate, its template, the credential name printed on it (default: the course title) and how many months it stays valid (`NULL` = never expires). Courses without settings award none.
- **Requirements**: every lesson complete (`enrolments.completed_at`) and every published, required assessment passed with a result the student can see (hidden results count once released). Revoked access blocks it.
- **Automatic issue** happens inside the transaction that completes the requirements: the last lesson, an automatically graded pass, a manual grade, a result release, or switching certificates on for a course students have already finished. At most one automatic certificate per student and course, ever: a revoked certificate is not re-issued automatically.
- **Manual issue** needs a reason; issuing to a student who hasn't met the requirements needs `override: true` and is audited as `certificate.issued_override`. A unique index allows only one current certificate per student and course.
- **Reissue** supersedes the old certificate and creates a new number with the current name, template and credential, keeping the original award date. `expiresAt` can be changed at the same time (manual renewal). **Revoke** needs a reason.
- **Certificate IDs** look like `3DG-7K2M-9QXP` (random, no look-alike characters). Everything printed is frozen in `certificates.content` when issued, and the certificate keeps its own references to the logo and signature files, so a PDF never changes afterwards.
- **PDFs** (A4 landscape, `pdfkit`) are drawn on request, with a link and QR code to `CERTIFICATE_VERIFY_URL/<number>` (default `USER_APP_URL/verify`, the student app's public check page, which reads `GET /api/public/certificates/:number`). Staff copies of revoked or replaced certificates are watermarked. Text the built-in PDF fonts can't draw (Tamil, Central European letters, Greek, Cyrillic) switches to the bundled Noto fonts in `assets/fonts` (SIL Open Font License, `src/lib/pdfFonts.js`); this applies to certificates and order receipts. Tamil mixed with English on one line is drawn piece by piece. For another script (for example Hindi or Arabic), add its Noto font there and to `pdfFonts.js`.
- **Emails**: issued, reissued and revoked certificates are emailed to the student whatever their notification settings (they are records, not reminders). Expiry reminders and renewal requests: see Phase 7.

After pulling Phase 6, run `npm install` (adds `pdfkit` and `qrcode`), `npm run db:migrate` (migration `006_certificates.sql`) and `npm run db:seed` (permission descriptions). New permissions `certificates.read` and `certificates.templates` are admin-only by default.

## Notifications (Phase 7)

- **Queue (outbox).** Every email is a row in `notifications`, written in the **same transaction** as the change that causes it (enrolment, payment, grade, certificate…), so an email exists exactly when the change does. After the commit the worker (`src/modules/notifications/worker.js`) sends it. Several API processes can run at once: each claims rows with `FOR UPDATE SKIP LOCKED`.
- **Retries.** A failed send waits 1, 5, 15, 60, 240 then 720 minutes before the next try, up to `max_attempts` (setting, default 5); then the email is `failed` until staff retry it (single or bulk). Every try is logged in `notification_deliveries` with the provider's response or error. Rows stuck in `sending` for 10 minutes (a process died) are queued again.
- **One-time links.** Verification, invitation, reset and email-change emails are `sensitive`: the log never shows their text, and the text is deleted once sent (or after 8 days). They can't be resent from the log once the text is gone; the person asks for a new link.
- **Templates.** Keys, variables, sample values and default English text are in `src/modules/notifications/catalog.js`. Staff edit the text per language (`email_template_texts`); the email uses the student's language, then the edited English, then the default. Placeholders are `{{name}}`; saving rejects unknown or unclosed placeholders and removing a required one (the link). Optional templates can be switched off (`email_template_settings`); account emails, announcements and certificate issued/revoked can't. Dates and amounts are written in the recipient's language and time zone.
- **Student settings.** `email_course_updates` turns off course reminders and announcements, `email_assessment_reminders` the result and retake emails, `email_certification_notices` the certificate expiry emails. Account, enrolment, payment and certificate issued/revoked emails are always sent. Emails not sent on purpose are kept as `skipped` with a reason (`template_off`, `preference_off`, `account_inactive`), so staff can see why someone got nothing. Test emails are never skipped.
- **Event emails.** Enrolment (and restored access) → `enrolment_confirmed`; recorded payment above 0 → `payment_received`; written answers marked, or hidden results released → `assessment_result` (results shown at submission and re-marks send nothing); retake override → `retake_granted`; certificate issued, reissued, revoked; announcements.
- **Reminders** (`reminders.js`, every `NOTIFICATION_REMINDER_MINUTES`, default 15): course access ending (steps in `course_expiry_days`, default 14 and 3 days; skipped once the course is finished or when access was granted inside the step) and ended; certificate expiring (default 30 and 7 days) and expired, with the renewal link; retake available (the waiting period after a fail is over) and retake deadline (default 3 days before). Each reminder has a `dedupe_key` (unique), so it is sent once however often the check runs; a changed expiry date starts the steps again. Reminders missed while nothing ran are still sent up to 3 days late. A Postgres advisory lock stops two servers checking at once. Failed results still hidden from the student never trigger retake emails.
- **Renewal.** Certificate expiry emails link to `renewal_url` (setting; `{certificateNumber}` is replaced) or, when empty, the student app's My courses page, where the student can **ask to renew** (`certificate_renewal_requests`). Staff see open requests in the certificate register (`?renewal=requested`) and on the certificate. Reissuing with a new expiry closes the request as renewed; staff can also dismiss it. While a request is open, no more expiry emails are sent for that certificate.
- **Announcements** (`announcements`): staff with `announcements.manage` (instructors by default) post to a published course's students with access now, or also those whose access expired. Students see them in the app whatever their email settings. Deleting one cancels unsent emails.
- **Running it.** `npm start` runs the worker and the reminder timer inside the API (`NOTIFICATIONS_WORKER=on`). IIS (iisnode) stops an idle app, so timers don't run while nobody uses the API: schedule `npm run notifications:run` (reminders, then sends what is due, then exits) every 15 minutes with Windows Task Scheduler, in the API folder. Staff can also run it from the admin panel (`POST /api/admin/notifications/run`).
- `notifications.read` (email log, templates, settings) and `notifications.manage` (edit, retry, cancel, run) are admin-only by default.

After pulling Phase 7, run `npm run db:migrate` (migration `007_notifications.sql`) and `npm run db:seed`, add `NOTIFICATIONS_WORKER` / `NOTIFICATION_REMINDER_MINUTES` to `.env` if you want other than the defaults, and restart the API. On IIS, also create the scheduled task:

```
schtasks /Create /SC MINUTE /MO 15 /TN "3DG LMS notifications" /TR "cmd /c cd /d D:\path\to\3DG_ADMIN_BE && npm run notifications:run >> storage\notifications.log 2>&1"
```

## Errors

Every error has the shape `{ "error": { "code": "...", "message": "...", "details"?: [...] } }`. Codes the frontends should handle:

| Code | Status | Frontend action |
|---|---|---|
| `TOKEN_EXPIRED` | 401 | Call `/auth/refresh`, then retry the request |
| `SESSION_EXPIRED` | 401 | Session ended (logout, revoked, password reset). Go to login. |
| `UNAUTHENTICATED`, `INVALID_TOKEN` | 401 | Go to login |
| `ACCOUNT_INACTIVE` | 403 | Account deactivated – show a contact-support message |
| `EMAIL_NOT_VERIFIED` | 403 | Offer to resend the verification email |
| `FORBIDDEN` | 403 | No permission |
| `VALIDATION_ERROR` | 400 | Show `details[].field` / `details[].message` next to the form fields |
| `RATE_LIMITED` | 429 | Too many attempts – try later |
| `FILE_TOO_LARGE`, `PAYLOAD_TOO_LARGE` | 413 | File over its size limit, or JSON body over 1 MB |
| `UNSUPPORTED_FILE_TYPE`, `WRONG_FILE_KIND` | 400 | Show the allowed file types |
| `PUBLISH_BLOCKED` | 422 | `details[lang].errors` lists what to fix before publishing |
| `ASSET_IN_USE` | 409 | File is used by a course or a certificate; `details` says where |
| `WRONG_LANGUAGE` | 400 | The chosen file is in another language's library: pick one in the lesson's (or subtitle's) language or Shared, or move the file |
| `ASSET_LANGUAGE_IN_USE` | 409 | Can't move the file to that language: `details.lessons` lists the lessons in other languages that use it |
| `FOLDER_EXISTS`, `FOLDER_TOO_DEEP`, `FOLDER_NOT_FOUND`, `FOLDER_LANGUAGE_MISMATCH` | 400 | Folder form errors (see `details[].field`) |
| `FOLDER_NOT_EMPTY` | 409 | Move or delete what's inside first; `details` has `fileCount` and `folderCount` |
| `MEDIA_LINK_EXPIRED` | 403 | Re-fetch the resource to get fresh file links |
| `NOT_ENROLLED`, `ACCESS_REVOKED` | 403 | Student has no access to the course |
| `ACCESS_EXPIRED` | 403 | Access ended; `details.expiresAt` says when. Offer renewal. |
| `ALREADY_ENROLLED` | 409 | The student already has access; extend it instead |
| `ASSESSMENT_LOCKED`, `AWAITING_GRADING`, `ALREADY_PASSED`, `NO_ATTEMPTS_LEFT`, `RETAKE_WAITING`, `RETAKE_DEADLINE_PASSED`, `RETAKE_FEE_REQUIRED`, `ASSESSMENT_UNAVAILABLE` | 409 | The student can't start an attempt; `details.eligibility` explains (e.g. `nextAvailableAt`, `retakeFee`) |
| `ATTEMPT_TIME_UP`, `ATTEMPT_SUBMITTED` | 409 | The attempt is closed; load it to show the result |
| `INVALID_ANSWER` | 400 | The answer doesn't fit the question (unknown option, several options for a single-answer question) |
| `INVALID_OPTIONS` | 400 | Question options don't fit the type (e.g. a single-answer question needs exactly one correct option) |
| `QUESTION_IN_USE`, `BANK_IN_USE`, `ASSESSMENT_HAS_ATTEMPTS` | 409 | Can't delete: remove it from assessments first, or archive the assessment |
| `NO_QUESTIONS`, `NOT_ENOUGH_QUESTIONS` | 409 | Fix the questions before publishing |
| `GRADING_INCOMPLETE` | 400 | `details.questionIds` still need points |
| `ENROLMENT_NOT_FOUND`, `ASSESSMENT_NOT_FOUND` | 400 | Recording a payment for an unknown enrolment or assessment (`NOT_ENROLLED` with 400 here: the student isn't enrolled in the assessment's course) |
| `NO_RETAKE_FEE` | 409 | The assessment has no retake fee, so there's nothing to pay |
| `ALREADY_VOIDED` | 409 | The payment was voided before |
| `PAYMENT_USED` | 409 | The retake this fee paid for has started; it can't be voided |
| `NOT_ELIGIBLE` | 409 | Manual issue: the student hasn't met the requirements (`details.eligibility.missing`). Ask to confirm an override |
| `CERTIFICATE_EXISTS`, `CERTIFICATES_OFF`, `NOT_CURRENT`, `ALREADY_REVOKED`, `NO_TEMPLATE`, `TEMPLATE_IN_USE` | 409 | Certificate action not possible in the current state; show the message |
| `TEMPLATE_REQUIRED`, `TEMPLATE_NOT_FOUND`, `NAME_TAKEN` | 400 | Certificate settings or template form errors (see `details[].field`) |
| `CERTIFICATE_REVOKED` | 403 | The student's certificate was revoked; it can't be downloaded |
| `CERTIFICATE_NOT_FOUND` | 404 | Verification page: no certificate has this ID |
| `RENEWAL_REQUESTED` | 409 | The student already asked to renew this certificate |
| `NO_EXPIRY`, `NO_RENEWAL_REQUEST` | 409 | Renewal request not possible (certificate never expires / nothing open to dismiss) |
| `TEMPLATE_INVALID` | 400 | Email template text: `details[]` lists unknown/unclosed placeholders or a required one removed |
| `ALWAYS_SENT` | 409 | This email can't be switched off |
| `LANGUAGE_NOT_FOUND` | 400 | Email text for a language that isn't active |
| `NOT_RETRYABLE`, `NOT_CANCELLABLE`, `LINK_EXPIRED` | 409 | Email log action not possible in the email's state; show the message |
| `COURSE_NOT_PUBLISHED` | 409 | Announcements need a published course (also enrolment) |
| `ROLE_EXISTS` | 409 | Another role has this name |
| `ROLE_IN_USE` | 409 | People have this role: choose a role to move them to (`?moveTo=`) |
| `SYSTEM_ROLE` | 409 | Built-in roles can't be deleted |
| `ADMIN_ROLE_FIXED`, `STUDENT_ROLE_FIXED` | 400 | These roles' permissions can't be changed |
| `UNKNOWN_PERMISSION` | 400 | A permission key doesn't exist |
| `OWN_ROLE` | 403 | Non-admins can't change their own role |
| `PERMISSION_NOT_HELD` | 403 | Non-admins can only give or remove access they have themselves |
| `ROLE_TOO_POWERFUL` | 403 | The role can do things the caller can't, so only an admin can assign it or manage its accounts |
| `INVALID_ROLE` | 400 | Unknown role, or an invalid role to move people to |
| `PAID_ONLINE` | 409 | The payment came from an online order: refund the order instead of voiding it |
| `NOT_REFUNDABLE` | 409 | The order wasn't paid online, was free, or is already fully refunded |
| `PAYMENTS_NOT_CONFIGURED` | 503 | No Stripe keys on the server: checkout and refunds are off |
| `COUPON_CODE_TAKEN` | 409 | Another coupon has this code |
| `COUPON_USED` | 409 | The coupon was used in orders: switch it off instead of deleting it |
| `COUPON_INVALID` | 400 | Checkout: the coupon can't be used; show `details[0].message` |
| `CART_CHANGED`, `CART_EMPTY` | 409, 400 | Checkout: some courses can't be bought (`details` lists them) / nothing to buy |

## Security notes

- Passwords are hashed with bcrypt. Email, reset and invitation tokens and refresh tokens are stored only as SHA-256 hashes.
- Every request checks the session in the database, so logout, deactivation and revocation take effect immediately.
- Refresh tokens rotate on every use. Reusing an old one revokes the session (likely theft) and is recorded in the audit log.
- Forgot-password and resend-verification give the same response whether or not the email exists.
- `audit_logs` is append-only: a database trigger blocks updates and deletes.
- Uploads: the file type comes from the file's first bytes, not its name; files never leave the storage folder (keys are checked against path traversal). Media links are signed per file, expiry and download flag, so they can't be altered or reused after they expire.
