// Staff assigned to a course (course_staff). People whose role is limited to assigned
// courses (e.g. instructors) only see the courses they are assigned to; for other roles the
// assignment just shows who teaches the course.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { badRequest, notFound } = require("../../lib/errors");

const SELECT = `SELECT u.id, u.first_name AS "firstName", u.last_name AS "lastName", u.email, u.status,
    r.name AS role, r.label AS "roleLabel", r.course_scope = 'assigned' AS "limitedToAssigned",
    cs.assigned_at AS "assignedAt"
  FROM course_staff cs JOIN users u ON u.id = cs.user_id JOIN roles r ON r.id = u.role_id`;

async function assertCourse(db, courseId) {
  const { rows } = await db.query("SELECT 1 FROM courses WHERE id = $1", [courseId]);
  if (!rows[0]) throw notFound("Course not found");
}

/** Staff assigned to the course, by name. */
async function listCourseStaff(courseId) {
  await assertCourse({ query }, courseId);
  const { rows } = await query(`${SELECT} WHERE cs.course_id = $1 ORDER BY u.first_name, u.last_name`, [courseId]);
  return rows;
}

/** Replaces the course's staff with `userIds` (staff accounts only). */
async function setCourseStaff(actor, courseId, userIds, ctx) {
  const ids = [...new Set(userIds)];
  return withTransaction(async (db) => {
    await assertCourse(db, courseId);
    if (ids.length) {
      const { rows } = await db.query(
        `SELECT u.id FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = ANY($1::uuid[]) AND r.name <> 'student'`,
        [ids]
      );
      const found = new Set(rows.map((r) => r.id));
      const bad = ids.filter((id) => !found.has(id));
      if (bad.length) {
        throw badRequest("NOT_STAFF", "Only staff accounts can be assigned to a course", [
          { location: "body", field: "userIds", message: "Only staff accounts can be assigned to a course" },
        ]);
      }
    }
    const before = (await db.query("SELECT user_id FROM course_staff WHERE course_id = $1", [courseId])).rows.map((r) => r.user_id);
    await db.query("DELETE FROM course_staff WHERE course_id = $1 AND NOT (user_id = ANY($2::uuid[]))", [courseId, ids]);
    for (const id of ids) {
      await db.query(
        `INSERT INTO course_staff (course_id, user_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [courseId, id, actor.id]
      );
    }
    const added = ids.filter((id) => !before.includes(id));
    const removed = before.filter((id) => !ids.includes(id));
    if (added.length || removed.length) {
      await audit(db, {
        actor, action: "course.staff_changed", entityType: "course", entityId: courseId,
        before: { userIds: before }, after: { userIds: ids, added, removed }, ctx,
      });
    }
    const { rows } = await db.query(`${SELECT} WHERE cs.course_id = $1 ORDER BY u.first_name, u.last_name`, [courseId]);
    return rows;
  });
}

/** A staff member who creates a course while limited to assigned courses gets assigned to it. */
async function assignCreator(courseId, userId) {
  await query(
    "INSERT INTO course_staff (course_id, user_id, assigned_by) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING",
    [courseId, userId]
  );
}

/** The courses a staff member is assigned to (for their user page). */
async function coursesOfStaff(userId) {
  const { rows } = await query(
    `SELECT c.id, c.slug, c.status, COALESCE(ct.title, c.slug) AS title, cs.assigned_at AS "assignedAt"
     FROM course_staff cs JOIN courses c ON c.id = cs.course_id
     LEFT JOIN course_translations ct ON ct.course_id = c.id AND ct.language_code = c.fallback_language_code
     WHERE cs.user_id = $1 ORDER BY title`,
    [userId]
  );
  return rows;
}

/** Replaces the courses a staff member is assigned to. */
async function setStaffCourses(actor, userId, courseIds, ctx) {
  const ids = [...new Set(courseIds)];
  return withTransaction(async (db) => {
    const { rows: user } = await db.query(
      "SELECT r.name AS role FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1",
      [userId]
    );
    if (!user[0]) throw notFound("User not found");
    if (user[0].role === "student") throw badRequest("NOT_STAFF", "Only staff accounts can be assigned to courses");
    if (ids.length) {
      const { rows } = await db.query("SELECT id FROM courses WHERE id = ANY($1::uuid[])", [ids]);
      if (rows.length !== ids.length) {
        throw badRequest("COURSE_NOT_FOUND", "Course not found", [{ location: "body", field: "courseIds", message: "Course not found" }]);
      }
    }
    const before = (await db.query("SELECT course_id FROM course_staff WHERE user_id = $1", [userId])).rows.map((r) => r.course_id);
    await db.query("DELETE FROM course_staff WHERE user_id = $1 AND NOT (course_id = ANY($2::uuid[]))", [userId, ids]);
    for (const id of ids) {
      await db.query(
        "INSERT INTO course_staff (course_id, user_id, assigned_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [id, userId, actor.id]
      );
    }
    if (ids.length !== before.length || ids.some((id) => !before.includes(id))) {
      await audit(db, {
        actor, action: "user.courses_changed", entityType: "user", entityId: userId,
        before: { courseIds: before }, after: { courseIds: ids }, ctx,
      });
    }
    return coursesOfStaff(userId);
  });
}

module.exports = { listCourseStaff, setCourseStaff, assignCreator, coursesOfStaff, setStaffCourses };
