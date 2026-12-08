// Support requests (tickets): students ask for help from the student app and follow the
// answer there; staff with support.manage answer, assign and resolve them in the admin panel.
// Data requests (a copy of their data, deleting the account, correcting details) are
// requests with category 'data_request'.
//
// Status: open (waiting for the team) -> answered (waiting for the student) -> resolved.
// A student message on an answered or resolved request opens it again.
const env = require("../../config/env");
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { badRequest, notFound } = require("../../lib/errors");
const { enqueue } = require("../notifications/queue");
const { scopeWhere } = require("../../lib/scope");
const { phrase } = require("../../lib/translations");

const CATEGORIES = ["course", "assessment", "certificate", "payment", "technical", "account", "data_request", "other"];
const CATEGORY_LABELS = {
  course: "Course access or content",
  assessment: "Assessments and retakes",
  certificate: "Certificates",
  payment: "Payments, orders and refunds",
  technical: "Technical problem",
  account: "Account and sign-in",
  data_request: "Personal data request",
  other: "Something else",
};
const DATA_REQUESTS = ["export", "deletion", "correction"];
const DATA_REQUEST_LABELS = { export: "A copy of my data", deletion: "Delete my account", correction: "Correct my details" };

const studentLink = (id) => `${env.USER_APP_URL}/help/requests/${id}`;
const adminLink = (id) => `${env.ADMIN_APP_URL}/support/${id}`;
const fullName = (first, last) => [first, last].filter(Boolean).join(" ");
const likePattern = (q) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

// ---------------------------------------------------------------------------
// Settings (contact details shown to students, who is told about new requests)
// ---------------------------------------------------------------------------

function toSettings(r) {
  return {
    contactEmail: r.contact_email,
    contactPhone: r.contact_phone,
    hours: r.hours,
    responseTimeHours: r.response_time_hours,
    notifyEmail: r.notify_email,
    updatedAt: r.updated_at,
  };
}

async function getSettings(db = { query }) {
  const { rows } = await db.query("SELECT * FROM support_settings WHERE id");
  return toSettings(rows[0]);
}

/** What students see: how to reach the team (no internal addresses). */
async function publicContact() {
  const s = await getSettings();
  return { email: s.contactEmail, phone: s.contactPhone, hours: s.hours, responseTimeHours: s.responseTimeHours };
}

async function saveSettings(actor, input, ctx) {
  return withTransaction(async (db) => {
    const before = await getSettings(db);
    const next = { ...before, ...input };
    await db.query(
      `UPDATE support_settings SET contact_email = $1, contact_phone = $2, hours = $3, response_time_hours = $4,
         notify_email = $5, updated_by = $6, updated_at = NOW() WHERE id`,
      [next.contactEmail || null, next.contactPhone || null, next.hours || null, next.responseTimeHours, next.notifyEmail || null, actor.id]
    );
    const after = await getSettings(db);
    await audit(db, { actor, action: "support.settings_changed", entityType: "support_settings", entityId: null, before, after, ctx });
    return after;
  });
}

/** "2 days" style text for the usual response time, in the email's language. */
function responseTimeText(hours, lang = "en") {
  const say = (key, n) => phrase(lang, key).replace("{n}", String(n));
  if (hours % 24 === 0) {
    const days = hours / 24;
    return days === 1 ? say("oneDay") : say("days", days);
  }
  return hours === 1 ? say("oneHour") : say("hours", hours);
}

// ---------------------------------------------------------------------------
// Shaping
// ---------------------------------------------------------------------------

const TICKET_SELECT = `SELECT t.*, u.first_name, u.last_name, u.email, u.anonymised_at,
    a.first_name AS assigned_first, a.last_name AS assigned_last,
    COALESCE((SELECT title FROM course_translations ct WHERE ct.course_id = c.id
              AND ct.language_code = COALESCE(up.language_code, c.fallback_language_code)),
             (SELECT title FROM course_translations ct WHERE ct.course_id = c.id
              AND ct.language_code = c.fallback_language_code), c.slug) AS course_title,
    (SELECT m.body FROM support_messages m WHERE m.ticket_id = t.id AND NOT m.internal
     ORDER BY m.created_at DESC LIMIT 1) AS last_message,
    (SELECT COUNT(*)::int FROM support_messages m WHERE m.ticket_id = t.id AND NOT m.internal) AS message_count
  FROM support_tickets t
  JOIN users u ON u.id = t.user_id
  LEFT JOIN user_preferences up ON up.user_id = t.user_id
  LEFT JOIN users a ON a.id = t.assigned_to
  LEFT JOIN courses c ON c.id = t.course_id`;

const preview = (text) => {
  if (!text) return null;
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 140 ? `${one.slice(0, 139)}…` : one;
};

function toTicket(r, { forStudent = false } = {}) {
  const base = {
    id: r.id,
    number: r.number,
    subject: r.subject,
    category: r.category,
    dataRequest: r.data_request,
    status: r.status,
    course: r.course_id ? { id: r.course_id, title: r.course_title } : null,
    lastMessage: preview(r.last_message),
    messageCount: r.message_count,
    lastMessageAt: r.last_message_at,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
  if (forStudent) {
    return {
      ...base,
      // A reply from the team the student hasn't opened yet.
      hasNewReply: Boolean(r.last_staff_reply_at && r.last_staff_reply_at > r.student_read_at),
    };
  }
  return {
    ...base,
    priority: r.priority,
    student: {
      id: r.user_id,
      name: fullName(r.first_name, r.last_name),
      email: r.email,
      anonymised: Boolean(r.anonymised_at),
    },
    assignedTo: r.assigned_to ? { id: r.assigned_to, name: fullName(r.assigned_first, r.assigned_last) } : null,
    firstResponseAt: r.first_response_at,
    lastStaffReplyAt: r.last_staff_reply_at,
    updatedAt: r.updated_at,
  };
}

async function messagesOf(db, ticketId, { includeInternal }) {
  const { rows } = await db.query(
    `SELECT m.id, m.body, m.from_staff, m.internal, m.created_at, m.author_id, u.first_name, u.last_name
     FROM support_messages m LEFT JOIN users u ON u.id = m.author_id
     WHERE m.ticket_id = $1 ${includeInternal ? "" : "AND NOT m.internal"}
     ORDER BY m.created_at, m.id`,
    [ticketId]
  );
  return rows.map((m) => ({
    id: m.id,
    body: m.body,
    fromStaff: m.from_staff,
    internal: m.internal,
    // Students see the first name of the person who answered ("Rahul from the 3D Golf team").
    author: m.author_id
      ? { id: includeInternal ? m.author_id : undefined, name: includeInternal ? fullName(m.first_name, m.last_name) : m.first_name }
      : null,
    createdAt: m.created_at,
  }));
}

async function ticketRow(db, id, lock = false) {
  const { rows } = await db.query(`${TICKET_SELECT} WHERE t.id = $1${lock ? " FOR UPDATE OF t" : ""}`, [id]);
  if (!rows[0]) throw notFound("Support request not found");
  return rows[0];
}

// ---------------------------------------------------------------------------
// Emails
// ---------------------------------------------------------------------------

/** Tells the assigned person, or the support inbox, that a student wrote. */
async function alertStaff(db, row, message, event) {
  let to = null;
  let userId = null;
  if (row.assigned_to) {
    userId = row.assigned_to;
  } else {
    to = (await getSettings(db)).notifyEmail;
    if (!to) return;
  }
  await enqueue(db, {
    templateKey: "support_staff_alert", userId, to: to ?? undefined, language: "en",
    relatedType: "support_ticket", relatedId: row.id,
    data: {
      ticketNumber: row.number, ticketSubject: row.subject, ticketLink: adminLink(row.id),
      studentName: fullName(row.first_name, row.last_name), studentEmail: row.email,
      category: row.data_request ? `${CATEGORY_LABELS.data_request}: ${DATA_REQUEST_LABELS[row.data_request]}` : CATEGORY_LABELS[row.category],
      messageText: message, event,
    },
  });
}

// ---------------------------------------------------------------------------
// Students
// ---------------------------------------------------------------------------

async function listMine(userId, { status }) {
  const values = [userId];
  let where = "t.user_id = $1";
  if (status === "active") where += " AND t.status <> 'resolved'";
  if (status === "resolved") where += " AND t.status = 'resolved'";
  const { rows } = await query(`${TICKET_SELECT} WHERE ${where} ORDER BY t.last_message_at DESC LIMIT 200`, values);
  return rows.map((r) => toTicket(r, { forStudent: true }));
}

async function createTicket(user, { category, dataRequest, courseId, subject, message }, ctx) {
  if (category === "data_request" && !dataRequest) {
    throw badRequest("VALIDATION_ERROR", "Choose what you need", [{ location: "body", field: "dataRequest", message: "Choose what you need" }]);
  }
  return withTransaction(async (db) => {
    if (courseId) {
      // Only a course the student is or was enrolled on.
      const { rows } = await db.query("SELECT 1 FROM enrolments WHERE user_id = $1 AND course_id = $2", [user.id, courseId]);
      if (!rows[0]) {
        throw badRequest("COURSE_NOT_FOUND", "Choose one of your courses", [{ location: "body", field: "courseId", message: "Choose one of your courses" }]);
      }
    }
    // Avoid accidental duplicates (double-click, retry).
    const dup = await db.query(
      `SELECT t.id FROM support_tickets t JOIN support_messages m ON m.ticket_id = t.id
       WHERE t.user_id = $1 AND t.subject = $2 AND m.body = $3 AND t.status <> 'resolved'
         AND t.created_at > NOW() - INTERVAL '2 minutes' LIMIT 1`,
      [user.id, subject, message]
    );
    if (dup.rows[0]) return getMine(user.id, dup.rows[0].id, { db });

    const { rows } = await db.query(
      `INSERT INTO support_tickets (user_id, category, data_request, course_id, subject, priority)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [user.id, category, category === "data_request" ? dataRequest : null, courseId ?? null, subject,
        category === "data_request" ? "high" : "normal"]
    );
    const id = rows[0].id;
    await db.query("INSERT INTO support_messages (ticket_id, author_id, from_staff, body) VALUES ($1, $2, FALSE, $3)", [id, user.id, message]);
    await audit(db, {
      actor: user, action: "support.ticket_created", entityType: "support_ticket", entityId: id,
      after: { category, dataRequest: dataRequest ?? null, courseId: courseId ?? null }, ctx,
    });
    const row = await ticketRow(db, id);
    const settings = await getSettings(db);
    await enqueue(db, {
      templateKey: "support_received", userId: user.id, relatedType: "support_ticket", relatedId: id,
      data: {
        ticketNumber: row.number, ticketSubject: row.subject, ticketLink: studentLink(id),
        responseTime: ({ lang }) => responseTimeText(settings.responseTimeHours, lang),
      },
    });
    await alertStaff(db, row, message, "New request");
    return getMine(user.id, id, { db, markRead: false });
  });
}

/** One of the student's requests with its conversation (internal notes left out). Opening it marks replies read. */
async function getMine(userId, id, { db = { query }, markRead = true } = {}) {
  const row = await ticketRow(db, id);
  if (row.user_id !== userId) throw notFound("Support request not found");
  if (markRead) await db.query("UPDATE support_tickets SET student_read_at = NOW() WHERE id = $1", [id]);
  return { ...toTicket(row, { forStudent: true }), messages: await messagesOf(db, id, { includeInternal: false }) };
}

async function replyAsStudent(user, id, { message }, ctx) {
  return withTransaction(async (db) => {
    const row = await ticketRow(db, id, true);
    if (row.user_id !== user.id) throw notFound("Support request not found");
    await db.query("INSERT INTO support_messages (ticket_id, author_id, from_staff, body) VALUES ($1, $2, FALSE, $3)", [id, user.id, message]);
    const reopened = row.status === "resolved";
    await db.query(
      `UPDATE support_tickets SET status = 'open', last_message_at = NOW(), student_read_at = NOW(),
         resolved_at = NULL WHERE id = $1`,
      [id]
    );
    if (reopened) {
      await audit(db, { actor: user, action: "support.ticket_reopened", entityType: "support_ticket", entityId: id, ctx });
    }
    await alertStaff(db, row, message, reopened ? "Request opened again" : "New reply");
    return getMine(user.id, id, { db });
  });
}

/** The student says their problem is solved. */
async function resolveAsStudent(user, id, ctx) {
  return withTransaction(async (db) => {
    const row = await ticketRow(db, id, true);
    if (row.user_id !== user.id) throw notFound("Support request not found");
    if (row.status !== "resolved") {
      await db.query("UPDATE support_tickets SET status = 'resolved', resolved_at = NOW() WHERE id = $1", [id]);
      await audit(db, { actor: user, action: "support.ticket_resolved", entityType: "support_ticket", entityId: id, after: { by: "student" }, ctx });
    }
    return getMine(user.id, id, { db });
  });
}

// ---------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------

function buildFilters({ q, status, category, assigned, courseId, userId, courseIds }, actor) {
  const where = [];
  const values = [];
  const add = (sql, value) => {
    values.push(value);
    where.push(sql.replaceAll("?", `$${values.length}`));
  };
  scopeWhere(courseIds, "t.course_id", where, values);
  if (q) {
    values.push(likePattern(q));
    const p = `$${values.length}`;
    where.push(`(t.number ILIKE ${p} OR t.subject ILIKE ${p} OR u.email ILIKE ${p} OR (u.first_name || ' ' || u.last_name) ILIKE ${p}
      OR EXISTS (SELECT 1 FROM support_messages m WHERE m.ticket_id = t.id AND m.body ILIKE ${p}))`);
  }
  if (status === "active") where.push("t.status <> 'resolved'");
  else if (status) add("t.status = ?", status);
  if (category) add("t.category = ?", category);
  if (assigned === "me") add("t.assigned_to = ?", actor.id);
  else if (assigned === "unassigned") where.push("t.assigned_to IS NULL");
  else if (assigned) add("t.assigned_to = ?", assigned);
  if (courseId) add("t.course_id = ?", courseId);
  if (userId) add("t.user_id = ?", userId);
  return { whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "", values };
}

const ORDER_SQL = {
  // Waiting longest first: what to answer next.
  waiting: "CASE t.status WHEN 'open' THEN 0 WHEN 'answered' THEN 1 ELSE 2 END, CASE t.priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, t.last_message_at ASC",
  newest: "t.created_at DESC",
  updated: "t.last_message_at DESC",
};

async function listTickets(actor, { sort, page, pageSize, ...filters }) {
  const { whereSql, values } = buildFilters(filters, actor);
  const total = (await query(
    `SELECT COUNT(*)::int AS n FROM support_tickets t JOIN users u ON u.id = t.user_id ${whereSql}`,
    values
  )).rows[0].n;
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `${TICKET_SELECT} ${whereSql} ORDER BY ${ORDER_SQL[sort]}, t.id LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(rows.map((r) => toTicket(r)), total, { page, pageSize });
}

/** Counts for the menu badge and the inbox tabs. */
async function summary(actor, courseIds) {
  const where = [];
  const values = [actor.id];
  scopeWhere(courseIds, "course_id", where, values);
  const { rows } = await query(
    `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open,
            COUNT(*) FILTER (WHERE status = 'answered')::int AS answered,
            COUNT(*) FILTER (WHERE status <> 'resolved' AND assigned_to IS NULL)::int AS unassigned,
            COUNT(*) FILTER (WHERE status = 'open' AND assigned_to = $1)::int AS mine,
            COUNT(*) FILTER (WHERE status <> 'resolved' AND category = 'data_request')::int AS data_requests
     FROM support_tickets ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`,
    values
  );
  const r = rows[0];
  return { open: r.open, answered: r.answered, unassigned: r.unassigned, mine: r.mine, dataRequests: r.data_requests };
}

async function getTicket(id) {
  const row = await ticketRow({ query }, id);
  const [messages, otherTickets] = await Promise.all([
    messagesOf({ query }, id, { includeInternal: true }),
    query(
      `SELECT id, number, subject, status, created_at AS "createdAt" FROM support_tickets
       WHERE user_id = $1 AND id <> $2 ORDER BY created_at DESC LIMIT 10`,
      [row.user_id, id]
    ),
  ]);
  return { ...toTicket(row), messages, otherRequests: otherTickets.rows };
}

/** Staff answer (emailed to the student) or internal note. `resolve` also closes the request. */
async function replyAsStaff(actor, id, { message, internal, resolve }, ctx) {
  return withTransaction(async (db) => {
    const row = await ticketRow(db, id, true);
    if (row.anonymised_at && !internal) {
      throw badRequest("ANONYMISED", "This student's account was closed, so they can't receive replies. Add an internal note instead.");
    }
    await db.query(
      "INSERT INTO support_messages (ticket_id, author_id, from_staff, internal, body) VALUES ($1, $2, TRUE, $3, $4)",
      [id, actor.id, internal, message]
    );
    if (!internal) {
      const status = resolve ? "resolved" : "answered";
      await db.query(
        `UPDATE support_tickets SET status = $2::varchar, last_message_at = NOW(), last_staff_reply_at = NOW(),
           first_response_at = COALESCE(first_response_at, NOW()),
           resolved_at = CASE WHEN $2::varchar = 'resolved' THEN NOW() ELSE NULL END,
           assigned_to = COALESCE(assigned_to, $3)
         WHERE id = $1`,
        [id, status, actor.id]
      );
      const staff = (await db.query("SELECT first_name FROM users WHERE id = $1", [actor.id])).rows[0];
      await enqueue(db, {
        templateKey: "support_reply", userId: row.user_id, relatedType: "support_ticket", relatedId: id, createdBy: actor.id,
        data: {
          ticketNumber: row.number, ticketSubject: row.subject, ticketLink: studentLink(id),
          replyText: message, staffName: staff?.first_name || "Someone",
        },
      });
    } else if (resolve) {
      await db.query("UPDATE support_tickets SET status = 'resolved', resolved_at = NOW() WHERE id = $1", [id]);
    }
    await audit(db, {
      actor, action: internal ? "support.note_added" : "support.replied", entityType: "support_ticket", entityId: id,
      after: { resolve: Boolean(resolve) }, ctx,
    });
    return null;
  }).then(() => getTicket(id));
}

/** Changes status, priority, category or who it is assigned to. */
async function updateTicket(actor, id, input, ctx, courseIds) {
  return withTransaction(async (db) => {
    const row = await ticketRow(db, id, true);
    const before = { status: row.status, priority: row.priority, assignedTo: row.assigned_to, category: row.category, courseId: row.course_id };
    if (input.assignedTo) {
      const { rows } = await db.query(
        `SELECT r.name AS role, EXISTS (SELECT 1 FROM role_permissions rp WHERE rp.role_id = r.id AND rp.permission_key = 'support.manage') AS can
         FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1 AND u.status = 'active'`,
        [input.assignedTo]
      );
      if (!rows[0] || !(rows[0].role === "admin" || rows[0].can)) {
        throw badRequest("CANNOT_ASSIGN", "Choose someone who can handle support requests", [
          { location: "body", field: "assignedTo", message: "Choose someone who can handle support requests" },
        ]);
      }
    }
    if (input.courseId && courseIds && !courseIds.includes(input.courseId)) {
      throw badRequest("COURSE_NOT_ASSIGNED", "Choose one of the courses you are assigned to");
    }
    const after = {
      status: input.status ?? row.status,
      priority: input.priority ?? row.priority,
      assignedTo: input.assignedTo === undefined ? row.assigned_to : input.assignedTo,
      category: input.category ?? row.category,
      courseId: input.courseId === undefined ? row.course_id : input.courseId,
    };
    const dataRequest = after.category === "data_request" ? input.dataRequest ?? row.data_request ?? "correction" : null;
    await db.query(
      `UPDATE support_tickets SET status = $2::varchar, priority = $3, assigned_to = $4, category = $5, data_request = $6, course_id = $7,
         resolved_at = CASE WHEN $2::varchar = 'resolved' THEN COALESCE(resolved_at, NOW()) ELSE NULL END
       WHERE id = $1`,
      [id, after.status, after.priority, after.assignedTo, after.category, dataRequest, after.courseId]
    );
    await audit(db, { actor, action: "support.ticket_updated", entityType: "support_ticket", entityId: id, before, after, ctx });
    if (after.status === "resolved" && row.status !== "resolved" && !row.anonymised_at) {
      await enqueue(db, {
        templateKey: "support_resolved", userId: row.user_id, relatedType: "support_ticket", relatedId: id, createdBy: actor.id,
        data: { ticketNumber: row.number, ticketSubject: row.subject, ticketLink: studentLink(id) },
      });
    }
    return null;
  }).then(() => getTicket(id));
}

/** Staff who can be given requests: admins and roles with support.manage, active. */
async function assignableStaff() {
  const { rows } = await query(
    `SELECT u.id, u.first_name AS "firstName", u.last_name AS "lastName", u.email, r.label AS "roleLabel"
     FROM users u JOIN roles r ON r.id = u.role_id
     WHERE u.status = 'active' AND (r.name = 'admin' OR EXISTS (
       SELECT 1 FROM role_permissions rp WHERE rp.role_id = r.id AND rp.permission_key = 'support.manage'))
     ORDER BY u.first_name, u.last_name`
  );
  return rows;
}

module.exports = {
  CATEGORIES, DATA_REQUESTS, CATEGORY_LABELS,
  getSettings, publicContact, saveSettings,
  listMine, createTicket, getMine, replyAsStudent, resolveAsStudent,
  listTickets, summary, getTicket, replyAsStaff, updateTicket, assignableStaff,
};
