const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const env = require("./config/env");
const authenticate = require("./middleware/authenticate");
const { requireRole, requireStaff } = require("./middleware/authorize");
const { notFoundHandler, errorHandler } = require("./middleware/errorHandler");

const authRoutes = require("./modules/auth/auth.routes");
const meRoutes = require("./modules/me/me.routes");
const userRoutes = require("./modules/users/users.routes");
const roleRoutes = require("./modules/roles/roles.routes");
const auditRoutes = require("./modules/audit/audit.routes");
const publicRoutes = require("./modules/public/public.routes");
const languageRoutes = require("./modules/languages/languages.routes");
const mediaRoutes = require("./modules/media/media.routes");
const mediaServeRoutes = require("./modules/media/media.serve");
const courseRoutes = require("./modules/courses/courses.routes");
const { pages: pageRoutes, faqs: faqRoutes } = require("./modules/cms/cms.routes");
const enrolmentRoutes = require("./modules/enrolments/enrolments.routes");
const learningRoutes = require("./modules/learning/learning.routes");
const assessmentModule = require("./modules/assessments/assessments.routes");
const { paymentRoutes } = require("./modules/payments/payments.routes");
const certificateModule = require("./modules/certificates/certificates.routes");
const notificationModule = require("./modules/notifications/notifications.routes");
const storeModule = require("./modules/store/store.routes");
const { webhookRoutes } = require("./modules/store/webhook");
const appTextModule = require("./modules/apptexts/apptexts.routes");
const supportModule = require("./modules/support/support.routes");
const reportRoutes = require("./modules/reports/reports.routes");
const { loadScope, assertCourseInScope } = require("./lib/scope");

const app = express();

app.set("trust proxy", env.TRUST_PROXY);
app.disable("x-powered-by");
app.use(helmet());
// Expose the file name of CSV downloads to the admin panel.
app.use(cors({ origin: env.corsOrigins, exposedHeaders: ["Content-Disposition"] }));
// Pages and lessons can hold long Markdown, so allow up to 1 MB of JSON.
// Stripe needs the raw body to check its signature, so the webhook comes before express.json.
app.use("/api/webhooks/stripe", webhookRoutes);
app.use(express.json({ limit: "1mb" }));

app.get("/health", (req, res) => res.json({ status: "ok" }));

// ---- Public (no login) ----------------------------------------------------
app.use("/api/public/certificates", certificateModule.publicRoutes);
app.use("/api/public/catalog", storeModule.publicRoutes);
app.use("/api/public/app-texts", appTextModule.publicRoutes);
app.use("/api/public/support", supportModule.publicRoutes);
app.use("/api/public", publicRoutes);
// Media files behind expiring signed links (the signature is the permission).
app.use("/api/media", mediaServeRoutes);

// ---- Student portal -------------------------------------------------------
app.use("/api/app/auth", authRoutes("app"));
app.use("/api/app/me", meRoutes);
const studentOnly = [authenticate, requireRole("student")];
app.use("/api/app/courses/:courseId/assessments", studentOnly, assessmentModule.studentCourseRoutes);
app.use("/api/app/courses/:courseId/certificate", studentOnly, certificateModule.studentCourseRoutes);
app.use("/api/app/courses/:courseId/announcements", studentOnly, notificationModule.studentAnnouncementRoutes);
app.use("/api/app/courses", studentOnly, learningRoutes);
app.use("/api/app/certificates", studentOnly, certificateModule.studentRoutes);
app.use("/api/app/attempts", studentOnly, assessmentModule.studentAttemptRoutes);
app.use("/api/app/checkout", studentOnly, storeModule.checkoutRoutes);
app.use("/api/app/orders", studentOnly, storeModule.studentOrderRoutes);
app.use("/api/app/support", studentOnly, supportModule.studentRoutes);

// ---- Admin portal (admins and instructors) --------------------------------
// loadScope sets req.courseIds: the courses a staff member may see (null = all; see lib/scope).
const adminOnly = [authenticate, requireStaff, loadScope];
// Course sub-resources: 404 for courses outside the staff member's assigned courses.
const courseInScope = (req, res, next) => {
  assertCourseInScope(req, req.params.courseId);
  next();
};
app.use("/api/admin/auth", authRoutes("admin"));
app.use("/api/admin/me", meRoutes);
app.use("/api/admin/users", adminOnly, userRoutes);
app.use("/api/admin/roles", adminOnly, roleRoutes);
app.use("/api/admin/dashboard", adminOnly, require("./modules/dashboard/dashboard.routes"));
app.use("/api/admin/audit-logs", adminOnly, auditRoutes);
app.use("/api/admin/languages", adminOnly, languageRoutes);
app.use("/api/admin/app-texts", adminOnly, appTextModule.adminRoutes);
app.use("/api/admin/media", adminOnly, mediaRoutes);
app.use("/api/admin/courses/:courseId/certificate-settings", adminOnly, courseInScope, certificateModule.courseSettingsRoutes);
app.use("/api/admin/courses/:courseId/announcements", adminOnly, courseInScope, notificationModule.announcementRoutes);
app.use("/api/admin/courses", adminOnly, courseRoutes);
app.use("/api/admin/pages", adminOnly, pageRoutes);
app.use("/api/admin/faqs", adminOnly, faqRoutes);
app.use("/api/admin/enrolments", adminOnly, enrolmentRoutes);
app.use("/api/admin/question-banks", adminOnly, assessmentModule.bankRoutes);
app.use("/api/admin/assessments", adminOnly, assessmentModule.assessmentRoutes);
app.use("/api/admin/attempts", adminOnly, assessmentModule.attemptRoutes);
app.use("/api/admin/payments", adminOnly, paymentRoutes);
app.use("/api/admin/orders", adminOnly, storeModule.adminOrderRoutes);
app.use("/api/admin/coupons", adminOnly, storeModule.adminCouponRoutes);
app.use("/api/admin/certificate-templates", adminOnly, certificateModule.templateRoutes);
app.use("/api/admin/certificates", adminOnly, certificateModule.adminRoutes);
app.use("/api/admin/email-templates", adminOnly, notificationModule.templateRoutes);
app.use("/api/admin/notification-settings", adminOnly, notificationModule.settingsRoutes);
app.use("/api/admin/notifications", adminOnly, notificationModule.logRoutes);
app.use("/api/admin/support", adminOnly, supportModule.adminRoutes);
app.use("/api/admin/reports", adminOnly, reportRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
