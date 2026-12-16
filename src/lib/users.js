// Shared user lookups and shaping so the API never leaks password hashes.
const { signedMediaUrl } = require("./mediaUrls");

const USER_COLUMNS = `u.id, u.email, u.first_name, u.last_name, u.phone, u.avatar_asset_id, u.status,
  u.country_code, u.profession, u.profession_other,
  u.email_verified_at, u.last_login_at, u.created_at, u.updated_at, u.anonymised_at, r.name AS role, r.label AS role_label,
  r.course_scope`;

function toPublicUser(row) {
  return {
    id: row.id,
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    phone: row.phone,
    // ISO 3166-1 alpha-2 country code and profession key (see lib/profile.js).
    country: row.country_code ?? null,
    profession: row.profession ?? null,
    professionOther: row.profession_other ?? null,
    // Students must give country and profession; the app asks for them until they do.
    profileComplete: row.role !== "student" || Boolean(row.country_code && row.profession),
    // Signed link that expires (MEDIA_URL_TTL_MINUTES); re-fetch the user for a new one.
    avatarUrl: row.avatar_asset_id ? signedMediaUrl(row.avatar_asset_id).url : null,
    role: row.role,
    roleLabel: row.role_label,
    status: row.status,
    emailVerified: Boolean(row.email_verified_at),
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // Closed on request: personal details were replaced (see privacy.service).
    anonymisedAt: row.anonymised_at ?? null,
    // Staff whose role only sees assigned courses (instructors).
    limitedToAssignedCourses: row.course_scope === 'assigned',
  };
}

async function findUserById(db, id) {
  const { rows } = await db.query(
    `SELECT ${USER_COLUMNS}, u.password_hash FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`,
    [id]
  );
  return rows[0] || null;
}

async function findUserByEmail(db, email) {
  const { rows } = await db.query(
    `SELECT ${USER_COLUMNS}, u.password_hash FROM users u JOIN roles r ON r.id = u.role_id WHERE LOWER(u.email) = LOWER($1)`,
    [email]
  );
  return rows[0] || null;
}

module.exports = { USER_COLUMNS, toPublicUser, findUserById, findUserByEmail };
