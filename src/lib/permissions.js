// Every permission key the platform knows about. Later phases use the
// course/assessment/payment/certificate keys; they are seeded now so admins
// can configure instructor permissions from day one.
const PERMISSIONS = {
  "users.read": "View user accounts",
  "users.manage": "Invite, edit, activate and deactivate users",
  "roles.manage": "Change role permissions",
  "audit.read": "View audit logs",
  "languages.manage": "Manage platform languages",
  "settings.manage": "Change platform settings",
  "courses.read": "View courses and content",
  "courses.manage": "Create and edit courses and content",
  "courses.publish": "Publish and archive courses",
  "enrolments.read": "View enrolments and learning progress",
  "enrolments.manage": "Enrol students and change course access",
  "assessments.read": "View assessments, question banks and results",
  "assessments.manage": "Create assessments and change assessment rules",
  "assessments.grade": "Grade assessment attempts manually",
  "retakes.override": "Override retake rules",
  "certificates.read": "View certificates and the certificate register",
  "certificates.templates": "Manage certificate templates and course certificate settings",
  "certificates.issue": "Issue and reissue certificates",
  "certificates.revoke": "Revoke certificates",
  "payments.read": "View payments",
  "payments.manage": "Record and void payments",
  "announcements.manage": "Post course announcements",
  "notifications.read": "View the email log",
  "notifications.manage": "Edit email templates and reminder settings, retry failed emails",
  "reports.read": "View reports and analytics",
  "support.manage": "Handle support requests",
  "pages.manage": "Edit FAQs and policy pages",
};

// The admin role bypasses permission checks entirely; it is listed for clarity.
const DEFAULT_ROLE_PERMISSIONS = {
  admin: Object.keys(PERMISSIONS),
  instructor: ["courses.read", "users.read", "enrolments.read", "assessments.read", "assessments.grade", "announcements.manage", "reports.read"],
  student: [],
};

/**
 * Permissions that only make sense together with another one: you can't edit what
 * you can't see. Saving a role adds the implied keys automatically.
 */
const IMPLIES = {
  "users.manage": ["users.read"],
  "roles.manage": ["users.read"],
  "courses.manage": ["courses.read"],
  "courses.publish": ["courses.read"],
  "announcements.manage": ["courses.read"],
  "enrolments.manage": ["enrolments.read"],
  "assessments.manage": ["assessments.read"],
  "assessments.grade": ["assessments.read"],
  "retakes.override": ["assessments.read"],
  "certificates.templates": ["certificates.read"],
  "certificates.issue": ["certificates.read"],
  "certificates.revoke": ["certificates.read"],
  "payments.manage": ["payments.read"],
  "notifications.manage": ["notifications.read"],
};

/** Adds every implied permission and drops duplicates; keeps PERMISSIONS order. */
function withImplied(keys) {
  const set = new Set(keys);
  let grew = true;
  while (grew) {
    grew = false;
    for (const key of [...set]) {
      for (const needed of IMPLIES[key] ?? []) {
        if (!set.has(needed)) {
          set.add(needed);
          grew = true;
        }
      }
    }
  }
  const order = Object.keys(PERMISSIONS);
  return [...set].sort((a, b) => order.indexOf(a) - order.indexOf(b));
}

/**
 * How the permissions are shown to people: one row per area with access levels.
 * Levels are cumulative (each includes the ones before it); `extras` are separate
 * switches. Every permission appears exactly once. `available: false` marks areas
 * whose screens are not built yet.
 */
const AREAS = [
  {
    key: "courses",
    label: "Courses & content",
    description: "Courses, modules, lessons, translations and the media library.",
    levels: [
      { key: "view", label: "View only", permissions: ["courses.read"], summary: "See courses, lessons and media." },
      { key: "edit", label: "Can edit", permissions: ["courses.manage"], summary: "Also create and change courses, lessons and media." },
      { key: "full", label: "Full access", permissions: ["courses.publish"], summary: "Also publish, unpublish and archive courses." },
    ],
    extras: [{ key: "announcements.manage", label: "Post course announcements", summary: "Post and delete announcements; students get them by email." }],
  },
  {
    key: "enrolments",
    label: "Enrolments",
    description: "Who is on which course, their access dates and progress.",
    levels: [
      { key: "view", label: "View only", permissions: ["enrolments.read"], summary: "See enrolments and learning progress." },
      { key: "edit", label: "Can edit", permissions: ["enrolments.manage"], summary: "Also enrol students and change, extend or revoke access." },
    ],
    extras: [],
  },
  {
    key: "assessments",
    label: "Assessments",
    description: "Quizzes and exams, question banks, attempts and grading.",
    levels: [
      { key: "view", label: "View only", permissions: ["assessments.read"], summary: "See assessments, questions and results." },
      { key: "grade", label: "Can grade", permissions: ["assessments.grade"], summary: "Also mark written answers and release results." },
      { key: "edit", label: "Full access", permissions: ["assessments.manage"], summary: "Also create assessments and questions and change their rules." },
    ],
    extras: [{ key: "retakes.override", label: "Give extra attempts", summary: "Waive retake limits, waiting times and fees for a student." }],
  },
  {
    key: "payments",
    label: "Payments",
    description: "Course and retake payments recorded by staff.",
    levels: [
      { key: "view", label: "View only", permissions: ["payments.read"], summary: "See payments and totals." },
      { key: "edit", label: "Can edit", permissions: ["payments.manage"], summary: "Also record and void payments." },
    ],
    extras: [],
  },
  {
    key: "certificates",
    label: "Certificates",
    description: "The certificate register, templates and course certificate settings.",
    levels: [
      { key: "view", label: "View only", permissions: ["certificates.read"], summary: "See and download certificates." },
      { key: "issue", label: "Can issue", permissions: ["certificates.issue"], summary: "Also issue certificates by hand and reissue them." },
      { key: "full", label: "Full access", permissions: ["certificates.templates", "certificates.revoke"], summary: "Also revoke certificates and manage templates and course settings." },
    ],
    extras: [],
  },
  {
    key: "emails",
    label: "Emails",
    description: "The email log, email templates and reminder settings.",
    levels: [
      { key: "view", label: "View only", permissions: ["notifications.read"], summary: "See every email sent and its status." },
      { key: "edit", label: "Can edit", permissions: ["notifications.manage"], summary: "Also edit templates and reminders, and resend or cancel emails." },
    ],
    extras: [],
  },
  {
    key: "website",
    label: "Website pages & FAQs",
    description: "Privacy policy, terms and other pages, and the FAQs.",
    levels: [{ key: "edit", label: "Can edit", permissions: ["pages.manage"], summary: "Create, edit and publish pages and FAQs." }],
    extras: [],
  },
  {
    key: "users",
    label: "Users & roles",
    description: "Staff and student accounts, and what each role may do.",
    levels: [
      { key: "view", label: "View only", permissions: ["users.read"], summary: "See accounts and roles." },
      { key: "edit", label: "Can edit", permissions: ["users.manage"], summary: "Also invite, edit, deactivate and reset accounts." },
      { key: "full", label: "Full access", permissions: ["roles.manage"], summary: "Also create roles and change their permissions." },
    ],
    extras: [],
    sensitive: true,
  },
  {
    key: "settings",
    label: "Platform settings",
    description: "Languages available to students and staff, and other settings.",
    levels: [{ key: "edit", label: "Can edit", permissions: ["languages.manage", "settings.manage"], summary: "Add, switch on or off and change languages and settings." }],
    extras: [],
  },
  {
    key: "audit",
    label: "Audit log",
    description: "Who changed what, and when.",
    levels: [{ key: "view", label: "View only", permissions: ["audit.read"], summary: "Read the audit log." }],
    extras: [],
  },
  {
    key: "reports",
    label: "Reports",
    description: "Reports on students, enrolments, progress, revenue, assessments, retakes, certificates and staff activity, with CSV export.",
    levels: [{ key: "view", label: "View only", permissions: ["reports.read"], summary: "See and export reports (for their assigned courses only, if the role is limited to them)." }],
    extras: [],
  },
  {
    key: "support",
    label: "Support requests",
    description: "Help requests and data requests from students, and the support contact details.",
    levels: [{ key: "edit", label: "Can handle", permissions: ["support.manage"], summary: "Read and answer requests, assign them and change their status." }],
    extras: [],
  },
];

module.exports = { PERMISSIONS, DEFAULT_ROLE_PERMISSIONS, IMPLIES, AREAS, withImplied };
