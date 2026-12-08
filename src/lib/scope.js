// Course scope: roles set to "assigned courses only" (roles.course_scope = 'assigned', e.g.
// instructors) see only the courses they are assigned to (course_staff), and those courses'
// students, enrolments, assessments, certificates, payments, support requests and reports.
//
// `loadScope` runs for every staff request and sets `req.courseIds`:
//   null      -> every course (admins and roles with course_scope 'all')
//   string[]  -> only these course ids (may be empty)
const { query } = require("../config/db");
const { notFound, badRequest } = require("./errors");

const CACHE_TTL_MS = 60 * 1000;
const roleCache = new Map();

async function roleScope(role) {
  const hit = roleCache.get(role);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.scope;
  const { rows } = await query("SELECT course_scope FROM roles WHERE name = $1", [role]);
  const scope = rows[0]?.course_scope ?? "all";
  roleCache.set(role, { scope, at: Date.now() });
  return scope;
}

/** Call after changing a role's course scope. */
const clearScopeCache = () => roleCache.clear();

/** The course ids a staff member may see, or null for all. */
async function courseIdsFor(user) {
  if (!user || user.role === "admin") return null;
  if ((await roleScope(user.role)) !== "assigned") return null;
  const { rows } = await query("SELECT course_id FROM course_staff WHERE user_id = $1", [user.id]);
  return rows.map((r) => r.course_id);
}

/** Express middleware: sets req.courseIds (after authenticate). */
async function loadScope(req, res, next) {
  req.courseIds = await courseIdsFor(req.user);
  next();
}

const inScope = (req, courseId) => !req.courseIds || (courseId != null && req.courseIds.includes(courseId));

/** 404 when the course is outside the staff member's courses (as if it didn't exist). */
function assertCourseInScope(req, courseId, message = "Course not found") {
  if (!inScope(req, courseId)) throw notFound(message);
}

/** For create/update bodies: a 400 on the field instead of a 404. */
function assertCourseFieldInScope(req, courseId, field = "courseId") {
  if (!req.courseIds) return;
  if (!courseId || !req.courseIds.includes(courseId)) {
    throw badRequest("COURSE_NOT_ASSIGNED", "Choose one of the courses you are assigned to", [
      { location: "body", field, message: "Choose one of the courses you are assigned to" },
    ]);
  }
}

/**
 * Adds "<column> = ANY($n)" to a where list when the request is scoped.
 * @param {string[] | null | undefined} courseIds
 * @param {string} column e.g. "e.course_id"
 * @param {string[]} where
 * @param {unknown[]} values
 */
function scopeWhere(courseIds, column, where, values) {
  if (!courseIds) return;
  values.push(courseIds);
  where.push(`${column} = ANY($${values.length}::uuid[])`);
}

/**
 * Router.param handler factory: looks up the course of the record behind a route parameter
 * and 404s when it is outside the request's scope. Skipped for unscoped requests.
 * @param {string} sql query returning one row with `course_id` for $1 (the param value)
 * @param {string} message
 */
const scopeParam = (sql, message) => async (req, res, next, value) => {
  if (!req.courseIds) return next();
  let courseId = null;
  try {
    courseId = (await query(sql, [value])).rows[0]?.course_id ?? null;
  } catch (err) {
    if (err.code !== "22P02") throw err; // not a uuid: let validation answer
    return next();
  }
  if (courseId !== null && !req.courseIds.includes(courseId)) throw notFound(message);
  next();
};

/** 404 unless the record's course (from `sql`, one row with course_id) is in scope. */
async function assertRecordInScope(req, sql, id, message) {
  if (!req.courseIds) return;
  const courseId = (await query(sql, [id])).rows[0]?.course_id ?? null;
  if (courseId === null || !req.courseIds.includes(courseId)) throw notFound(message);
}

// Lookups of the course behind common records, for scopeParam / assertRecordInScope.
const COURSE_OF = {
  enrolment: "SELECT course_id FROM enrolments WHERE id = $1",
  assessment: "SELECT course_id FROM assessments WHERE id = $1",
  attempt: "SELECT a.course_id FROM assessment_attempts t JOIN assessments a ON a.id = t.assessment_id WHERE t.id = $1",
  certificate: "SELECT course_id FROM certificates WHERE id = $1",
  payment: "SELECT course_id FROM payments WHERE id = $1",
  ticket: "SELECT course_id FROM support_tickets WHERE id = $1",
};

module.exports = {
  courseIdsFor, loadScope, inScope, assertCourseInScope, assertCourseFieldInScope, scopeWhere, scopeParam,
  assertRecordInScope, COURSE_OF, clearScopeCache,
};
