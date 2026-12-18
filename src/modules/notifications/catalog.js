// Every email the platform sends. Each template has a key, a category, the variables it can
// use (with sample values for previews) and default English text. Staff can rewrite the text
// per language (email_template_texts); the defaults here are used until they do.
//
// preference: the student email setting that turns it off (null = always sent).
// optional:   staff can switch the whole template off (account emails can't be).
// sensitive:  contains a one-time sign-in/reset link, so the log never shows its text and the
//             text is deleted once sent.
// required:   variables the text must keep (the link the email exists for).

const COMMON = {
  firstName: { label: "Recipient's first name", sample: "Sam" },
  lastName: { label: "Recipient's last name", sample: "Sand" },
  email: { label: "Recipient's email address", sample: "sam@example.com" },
  appUrl: { label: "Link to the recipient's app (student app or admin panel)", sample: "https://learn.example.com" },
};

const v = (label, sample) => ({ label, sample });
const COURSE = { courseTitle: v("Course title", "Short Game Skills") };
const TICKET = {
  ticketNumber: v("Request number", "SUP-1042"),
  ticketSubject: v("Request subject", "Can't open lesson 3"),
  ticketLink: v("Link to the request", "https://learn.example.com/help/requests/…"),
};
const OFF_COURSE = "\n\nYou can turn off course updates in your account settings.";
const OFF_ASSESS = "\n\nYou can turn off assessment emails in your account settings.";
const OFF_CERT = "\n\nYou can turn off certification reminders in your account settings.";
const OFF_NEW = "\n\nYou can turn off new course emails in your account settings.";
const OFF_PROGRESS = "\n\nYou can turn off weekly progress emails in your account settings.";

const TEMPLATES = {
  // ---- Account -------------------------------------------------------------
  verification: {
    name: "Verify email address",
    description: "Sent when a student registers, and when they ask for a new link.",
    category: "account", preference: null, optional: false, sensitive: true, required: ["link"],
    variables: { link: v("Verification link (expires in 24 hours)", "https://learn.example.com/verify-email?token=…") },
    subject: "Verify your email address",
    body: "Hi {{firstName}},\n\nConfirm your email address to activate your account:\n{{link}}\n\nThis link expires in 24 hours.",
  },
  invitation: {
    name: "Invitation",
    description: "Sent when staff create an account, and when they resend the invitation.",
    category: "account", preference: null, optional: false, sensitive: true, required: ["link"],
    variables: { link: v("Link to set a password (expires in 7 days)", "https://learn.example.com/accept-invite?token=…") },
    subject: "You have been invited to 3D Golf",
    body: "Hi {{firstName}},\n\nAn account has been created for you. Set your password to get started:\n{{link}}\n\nThis link expires in 7 days.",
  },
  password_reset: {
    name: "Password reset",
    description: "Sent when someone asks to reset their password, or staff send a reset link.",
    category: "account", preference: null, optional: false, sensitive: true, required: ["link"],
    variables: { link: v("Reset link (expires in 1 hour)", "https://learn.example.com/reset-password?token=…") },
    subject: "Reset your password",
    body: "Hi {{firstName}},\n\nUse this link to choose a new password:\n{{link}}\n\nThis link expires in 1 hour. If you did not ask for this, you can ignore this email.",
  },
  password_changed: {
    name: "Password changed",
    description: "Security notice after a password change or reset.",
    category: "account", preference: null, optional: false, sensitive: false, required: [],
    variables: {},
    subject: "Your password was changed",
    body: "Hi {{firstName}},\n\nThe password for your account was just changed and you have been signed out of other devices. If this was not you, reset your password immediately and contact support.",
  },
  email_change: {
    name: "Confirm new email address",
    description: "Sent to the new address when someone changes their email.",
    category: "account", preference: null, optional: false, sensitive: true, required: ["link"],
    variables: {
      link: v("Confirmation link (expires in 24 hours)", "https://learn.example.com/confirm-email-change?token=…"),
      newEmail: v("The new email address", "sam.new@example.com"),
    },
    subject: "Confirm your new email address",
    body: "Hi {{firstName}},\n\nConfirm that you want to use {{newEmail}} for your account:\n{{link}}\n\nThis link expires in 24 hours.",
  },
  email_changed: {
    name: "Email address changed",
    description: "Security notice sent to the old address after an email change.",
    category: "account", preference: null, optional: false, sensitive: false, required: [],
    variables: { newEmail: v("The new email address", "sam.new@example.com") },
    subject: "Your account email was changed",
    body: "Hi {{firstName}},\n\nThe email address on your account was changed to {{newEmail}}. If this was not you, contact support immediately.",
  },

  // ---- Courses -------------------------------------------------------------
  enrolment_confirmed: {
    name: "Course enrolment",
    description: "Sent when a student is given access to a course (or their access is restored).",
    category: "course", preference: null, optional: true, sensitive: false, required: [],
    variables: { ...COURSE, accessEnds: v("When access ends", "24 Feb 2027"), courseLink: v("Link to the course", "https://learn.example.com/courses/…") },
    subject: "You're enrolled: {{courseTitle}}",
    body: "Hi {{firstName}},\n\nYou now have access to {{courseTitle}}.\n\nAccess ends: {{accessEnds}}\nStart learning: {{courseLink}}",
  },
  course_expiring: {
    name: "Course access ending soon",
    description: "Reminder before a student's course access ends (timing in the reminder settings).",
    category: "course", preference: "email_course_updates", optional: true, sensitive: false, required: [],
    variables: {
      ...COURSE,
      accessEnds: v("When access ends", "24 Feb 2027"),
      daysLeft: v("Days left", "14"),
      lessonsLeft: v("Lessons not finished yet", "3"),
      courseLink: v("Link to the course", "https://learn.example.com/courses/…"),
    },
    subject: "{{courseTitle}}: your access ends in {{daysLeft}} days",
    body: "Hi {{firstName}},\n\nYour access to {{courseTitle}} ends on {{accessEnds}} ({{daysLeft}} days from now). You have {{lessonsLeft}} lessons left.\n\nContinue learning: {{courseLink}}" + OFF_COURSE,
  },
  course_expired: {
    name: "Course access ended",
    description: "Sent when a student's course access has ended.",
    category: "course", preference: "email_course_updates", optional: true, sensitive: false, required: [],
    variables: { ...COURSE, accessEnded: v("When access ended", "24 Feb 2027") },
    subject: "{{courseTitle}}: your access has ended",
    body: "Hi {{firstName}},\n\nYour access to {{courseTitle}} ended on {{accessEnded}}. Your progress is kept: contact 3D Golf to renew your access and carry on where you left off." + OFF_COURSE,
  },
  course_announcement: {
    name: "Course announcement",
    description: "An announcement posted by staff to a course's students.",
    category: "course", preference: "email_course_updates", optional: false, sensitive: false, required: ["announcementBody"],
    variables: {
      ...COURSE,
      announcementTitle: v("Announcement title", "New practice drills added"),
      announcementBody: v("Announcement text", "We have added three short-game drills to module 2."),
      courseLink: v("Link to the course", "https://learn.example.com/courses/…"),
    },
    subject: "{{courseTitle}}: {{announcementTitle}}",
    body: "Hi {{firstName}},\n\n{{announcementBody}}\n\nOpen the course: {{courseLink}}" + OFF_COURSE,
  },

  new_course_published: {
    name: "New course available",
    description: "Sent when a course is published for the first time, to students who turned on new course emails (and aren't enrolled yet).",
    category: "course", preference: "email_new_courses", optional: true, sensitive: false, required: [],
    variables: {
      ...COURSE,
      courseSummary: v("Course summary", "Sharpen your chipping, pitching and bunker play."),
      courseLink: v("Link to the course page", "https://learn.example.com/explore/short-game-skills"),
    },
    subject: "New course: {{courseTitle}}",
    body: "Hi {{firstName}},\n\nA new course is now available: {{courseTitle}}.\n\n{{courseSummary}}\n\nTake a look and try the free preview lessons: {{courseLink}}" + OFF_NEW,
  },
  learning_progress: {
    name: "Weekly learning progress",
    description: "A weekly summary of the courses a student is taking, for students who turned on learning progress emails.",
    category: "course", preference: "email_learning_progress", optional: true, sensitive: false, required: ["progressSummary"],
    variables: {
      progressSummary: v("Progress in each course (one line per course)", "• Short Game Skills: 40% done (6 of 15 lessons)\n• Putting Basics: 100% done (8 of 8 lessons)"),
      coursesLink: v("Link to My courses", "https://learn.example.com/courses"),
    },
    subject: "Your learning progress this week",
    body: "Hi {{firstName}},\n\nHere is where you are in your courses:\n\n{{progressSummary}}\n\nPick up where you left off: {{coursesLink}}" + OFF_PROGRESS,
  },

  // ---- Payments ------------------------------------------------------------
  payment_received: {
    name: "Payment confirmation",
    description: "Receipt sent when staff record a payment for a course or a retake fee.",
    category: "payment", preference: null, optional: true, sensitive: false, required: [],
    variables: {
      amount: v("Amount paid", "£49.00"),
      paidFor: v("What it pays for", "Short Game Skills"),
      paidOn: v("Date received", "26 Nov 2026"),
      method: v("How it was paid", "Bank transfer"),
      reference: v("Payment reference (or “–”)", "INV-1042"),
    },
    subject: "Payment received: {{amount}}",
    body: "Hi {{firstName}},\n\nThank you. We received your payment.\n\nAmount: {{amount}}\nFor: {{paidFor}}\nDate: {{paidOn}}\nMethod: {{method}}\nReference: {{reference}}",
  },

  order_paid: {
    name: "Order confirmation",
    description: "Receipt sent when a student pays for an order online (one email for the whole order).",
    category: "payment", preference: null, optional: true, sensitive: false, required: [],
    variables: {
      orderNumber: v("Order number", "ORD-1042"),
      amount: v("Total paid", "£98.00"),
      items: v("Courses bought, one per line", "• Short Game Skills – £49.00"),
      paidOn: v("Date paid", "26 Nov 2026"),
      ordersLink: v("Link to the student's orders", "https://learn.example.com/orders"),
    },
    subject: "Order {{orderNumber}} confirmed",
    body: "Hi {{firstName}},\n\nThank you for your purchase. We received {{amount}} on {{paidOn}}.\n\n{{items}}\n\nYour courses are ready in My courses. Your receipt is in Orders:\n{{ordersLink}}",
  },
  order_refunded: {
    name: "Refund confirmation",
    description: "Sent when an online order is refunded in full or in part.",
    category: "payment", preference: null, optional: true, sensitive: false, required: [],
    variables: {
      orderNumber: v("Order number", "ORD-1042"),
      amount: v("Amount refunded", "£49.00"),
      ordersLink: v("Link to the student's orders", "https://learn.example.com/orders"),
    },
    subject: "Refund for order {{orderNumber}}",
    body: "Hi {{firstName}},\n\nWe have refunded {{amount}} for order {{orderNumber}}. It can take 5–10 days to appear on your statement.\n\nDetails are in Orders:\n{{ordersLink}}",
  },

  // ---- Assessments ---------------------------------------------------------
  assessment_result: {
    name: "Assessment result",
    description: "Sent when a result the student couldn't see at submission becomes available (written answers marked, or hidden results released).",
    category: "assessment", preference: "email_assessment_reminders", optional: true, sensitive: false, required: [],
    variables: {
      ...COURSE,
      assessmentTitle: v("Assessment title", "Chipping check"),
      outcome: v("“Passed” or “Not passed”", "Passed"),
      score: v("Score (or “–” when hidden)", "85%"),
      resultLink: v("Link to the result", "https://learn.example.com/attempts/…"),
    },
    subject: "Your result: {{assessmentTitle}}",
    body: "Hi {{firstName}},\n\nYour result for {{assessmentTitle}} ({{courseTitle}}) is ready.\n\nResult: {{outcome}}\nScore: {{score}}\n\nSee the details: {{resultLink}}" + OFF_ASSESS,
  },
  retake_available: {
    name: "Retake available",
    description: "Sent when the waiting period after a failed attempt is over.",
    category: "assessment", preference: "email_assessment_reminders", optional: true, sensitive: false, required: [],
    variables: {
      ...COURSE,
      assessmentTitle: v("Assessment title", "Chipping check"),
      retakeDeadline: v("Last day to retake (or “no deadline”)", "10 Dec 2026"),
      attemptsLeft: v("Attempts left (or “unlimited”)", "1"),
      assessmentLink: v("Link to the assessment", "https://learn.example.com/courses/…/assessments/…"),
    },
    subject: "You can retake {{assessmentTitle}}",
    body: "Hi {{firstName}},\n\nYou can now retake {{assessmentTitle}} ({{courseTitle}}).\n\nAttempts left: {{attemptsLeft}}\nRetake by: {{retakeDeadline}}\n\nStart: {{assessmentLink}}" + OFF_ASSESS,
  },
  retake_deadline: {
    name: "Retake deadline reminder",
    description: "Reminder before the deadline for retakes (timing in the reminder settings).",
    category: "assessment", preference: "email_assessment_reminders", optional: true, sensitive: false, required: [],
    variables: {
      ...COURSE,
      assessmentTitle: v("Assessment title", "Chipping check"),
      retakeDeadline: v("Last day to retake", "10 Dec 2026"),
      daysLeft: v("Days left", "3"),
      assessmentLink: v("Link to the assessment", "https://learn.example.com/courses/…/assessments/…"),
    },
    subject: "{{daysLeft}} days left to retake {{assessmentTitle}}",
    body: "Hi {{firstName}},\n\nThe deadline to retake {{assessmentTitle}} ({{courseTitle}}) is {{retakeDeadline}}, {{daysLeft}} days from now.\n\nRetake it here: {{assessmentLink}}" + OFF_ASSESS,
  },
  retake_granted: {
    name: "Extra attempt given",
    description: "Sent when staff give a student an extra attempt (retake override).",
    category: "assessment", preference: "email_assessment_reminders", optional: true, sensitive: false, required: [],
    variables: {
      ...COURSE,
      assessmentTitle: v("Assessment title", "Chipping check"),
      useBy: v("Use it by (or “any time”)", "any time"),
      assessmentLink: v("Link to the assessment", "https://learn.example.com/courses/…/assessments/…"),
    },
    subject: "Another attempt at {{assessmentTitle}}",
    body: "Hi {{firstName}},\n\nYou have been given another attempt at {{assessmentTitle}} ({{courseTitle}}). Use it by: {{useBy}}.\n\nStart: {{assessmentLink}}" + OFF_ASSESS,
  },

  // ---- Certificates --------------------------------------------------------
  certificate_issued: {
    name: "Certificate issued",
    description: "Sent when a certificate is issued or reissued. Always sent: it is a record, not a reminder.",
    category: "certificate", preference: null, optional: false, sensitive: false, required: [],
    variables: {
      credentialName: v("Credential name", "Short Game Level 1"),
      certificateNumber: v("Certificate ID", "3DG-7K2M-QX9P"),
      expiresOn: v("Expiry date (or “no expiry date”)", "26 Nov 2028"),
      verifyUrl: v("Public verification link", "https://learn.example.com/verify/3DG-7K2M-QX9P"),
    },
    subject: "Your certificate: {{credentialName}}",
    body: "Hi {{firstName}},\n\nCongratulations! Your certificate for {{credentialName}} is ready.\n\nCertificate ID: {{certificateNumber}}\nValid until: {{expiresOn}}\nDownload it from your account: {{appUrl}}\n\nAnyone can check it is genuine here:\n{{verifyUrl}}",
  },
  certificate_revoked: {
    name: "Certificate revoked",
    description: "Sent when staff revoke a certificate.",
    category: "certificate", preference: null, optional: false, sensitive: false, required: [],
    variables: {
      credentialName: v("Credential name", "Short Game Level 1"),
      certificateNumber: v("Certificate ID", "3DG-7K2M-QX9P"),
    },
    subject: "Your certificate was revoked",
    body: "Hi {{firstName}},\n\nYour certificate {{certificateNumber}} ({{credentialName}}) has been revoked and is no longer valid. If you think this is a mistake, contact the 3D Golf team.",
  },
  certificate_expiring: {
    name: "Certificate expiring soon",
    description: "Reminder before a certificate expires, with a link to renew (timing and link in the reminder settings).",
    category: "certificate", preference: "email_certification_notices", optional: true, sensitive: false, required: ["renewalLink"],
    variables: {
      credentialName: v("Credential name", "Short Game Level 1"),
      certificateNumber: v("Certificate ID", "3DG-7K2M-QX9P"),
      expiresOn: v("Expiry date", "26 Nov 2028"),
      daysLeft: v("Days left", "30"),
      renewalLink: v("Renewal link", "https://learn.example.com/certificates"),
    },
    subject: "Your certificate expires in {{daysLeft}} days",
    body: "Hi {{firstName}},\n\nYour certificate {{certificateNumber}} ({{credentialName}}) expires on {{expiresOn}}.\n\nRenew it here: {{renewalLink}}" + OFF_CERT,
  },
  certificate_expired: {
    name: "Certificate expired",
    description: "Sent when a certificate has expired, with a link to renew.",
    category: "certificate", preference: "email_certification_notices", optional: true, sensitive: false, required: ["renewalLink"],
    variables: {
      credentialName: v("Credential name", "Short Game Level 1"),
      certificateNumber: v("Certificate ID", "3DG-7K2M-QX9P"),
      expiresOn: v("Expiry date", "26 Nov 2028"),
      renewalLink: v("Renewal link", "https://learn.example.com/certificates"),
    },
    subject: "Your certificate has expired",
    body: "Hi {{firstName}},\n\nYour certificate {{certificateNumber}} ({{credentialName}}) expired on {{expiresOn}} and is no longer shown as valid.\n\nRenew it here: {{renewalLink}}" + OFF_CERT,
  },

  // ---- Support -------------------------------------------------------------
  support_received: {
    name: "Support request received",
    description: "Sent to the student when they send a help request, with its number.",
    category: "support", preference: null, optional: true, sensitive: false, required: [],
    variables: {
      ...TICKET,
      responseTime: v("Usual time to answer", "2 working days"),
    },
    subject: "We received your request {{ticketNumber}}",
    body: "Hi {{firstName}},\n\nThank you for contacting 3D Golf. We received your request \"{{ticketSubject}}\" ({{ticketNumber}}) and usually answer within {{responseTime}}.\n\nYou can follow it and add details here:\n{{ticketLink}}",
  },
  support_reply: {
    name: "Support reply",
    description: "Sent to the student when the team answers their request. Always sent.",
    category: "support", preference: null, optional: false, sensitive: false, required: ["ticketLink"],
    variables: {
      ...TICKET,
      replyText: v("The team's reply", "Thanks for the details. We have extended your access by 30 days."),
      staffName: v("Who answered", "Rahul"),
    },
    subject: "Re: {{ticketSubject}} ({{ticketNumber}})",
    body: "Hi {{firstName}},\n\n{{staffName}} from the 3D Golf team answered your request:\n\n{{replyText}}\n\nReply or see the whole conversation here:\n{{ticketLink}}",
  },
  support_resolved: {
    name: "Support request resolved",
    description: "Sent to the student when the team marks their request as resolved.",
    category: "support", preference: null, optional: true, sensitive: false, required: [],
    variables: { ...TICKET },
    subject: "Your request {{ticketNumber}} is resolved",
    body: "Hi {{firstName}},\n\nWe have marked your request \"{{ticketSubject}}\" ({{ticketNumber}}) as resolved. If you still need help, reply here and it opens again:\n{{ticketLink}}",
  },
  support_staff_alert: {
    name: "New support message (to staff)",
    description: "Sent to the person a request is assigned to, or to the support inbox in the support settings, when a student writes.",
    category: "support", preference: null, optional: true, sensitive: false, required: ["ticketLink"],
    variables: {
      ...TICKET,
      studentName: v("Student's name", "Sam Sand"),
      studentEmail: v("Student's email", "sam@example.com"),
      category: v("Request type", "Course access"),
      messageText: v("What the student wrote", "I can't open lesson 3 on my phone."),
      event: v("“New request” or “New reply”", "New request"),
    },
    subject: "{{event}}: {{ticketSubject}} ({{ticketNumber}})",
    body: "{{event}} from {{studentName}} ({{studentEmail}})\nType: {{category}}\n\n{{messageText}}\n\nOpen it in the admin panel:\n{{ticketLink}}",
  },
};

const CATEGORIES = ["account", "course", "payment", "assessment", "certificate", "support"];

/** All variables a template may use: the common ones plus its own. */
const variablesOf = (key) => ({ ...COMMON, ...TEMPLATES[key].variables });

const PLACEHOLDER = /\{\{\s*([A-Za-z][A-Za-z0-9]*)\s*\}\}/g;

/** Replaces {{name}} with values; unknown names are left as they are (validation stops them on save). */
function render(text, values) {
  return text.replace(PLACEHOLDER, (all, name) => (values[name] === undefined || values[name] === null ? all : String(values[name])));
}

/** Placeholder names used in a text. */
const placeholdersIn = (text) => [...text.matchAll(PLACEHOLDER)].map((m) => m[1]);

/** Problems with edited text: unknown placeholders, required ones missing. */
function validateText(key, { subject, body }) {
  const allowed = variablesOf(key);
  const problems = [];
  for (const [field, text] of [["subject", subject], ["body", body]]) {
    const unknown = [...new Set(placeholdersIn(text).filter((n) => !allowed[n]))];
    if (unknown.length) problems.push({ field, message: `Unknown placeholder${unknown.length > 1 ? "s" : ""}: ${unknown.map((n) => `{{${n}}}`).join(", ")}` });
    const rest = text.replace(PLACEHOLDER, "");
    if (rest.includes("{{") || rest.includes("}}")) {
      problems.push({ field, message: "A placeholder is not closed: use {{name}}" });
    }
  }
  const used = new Set([...placeholdersIn(subject), ...placeholdersIn(body)]);
  const missing = TEMPLATES[key].required.filter((n) => !used.has(n));
  if (missing.length) problems.push({ field: "body", message: `Keep ${missing.map((n) => `{{${n}}}`).join(", ")}: the email doesn't work without it` });
  return problems;
}

/** Sample values for previews and test emails. */
const sampleValues = (key) => Object.fromEntries(Object.entries(variablesOf(key)).map(([n, d]) => [n, d.sample]));

module.exports = { TEMPLATES, COMMON, CATEGORIES, variablesOf, render, placeholdersIn, validateText, sampleValues };
