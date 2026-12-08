// Idempotent seed: languages, roles, permissions, bundled app text translations and the
// first admin account.
// Safe to run repeatedly. The admin is created only if SEED_ADMIN_EMAIL is set
// and no user with that email exists yet.
require("../src/config/env");
const { pool, withTransaction } = require("../src/config/db");
const { hashPassword } = require("../src/lib/password");
const { PERMISSIONS, DEFAULT_ROLE_PERMISSIONS } = require("../src/lib/permissions");
const { seedAppTexts } = require("../src/modules/apptexts/apptexts.service");

const ROLES = [
  { name: "admin", label: "Admin", description: "Full access to the platform" },
  { name: "instructor", label: "Instructor", description: "Teaches and grades; can do only what is switched on below" },
  { name: "student", label: "Student", description: "Learner; access limited to own records" },
];

async function main() {
  await withTransaction(async (db) => {
    await db.query(
      `INSERT INTO languages (code, name, native_name, is_default)
       VALUES ('en', 'English', 'English', TRUE)
       ON CONFLICT (code) DO NOTHING`
    );

    const newRoles = new Set();
    for (const role of ROLES) {
      const { rows } = await db.query(
        `INSERT INTO roles (name, label, description, is_system) VALUES ($1, $2, $3, TRUE)
         ON CONFLICT (name) DO NOTHING RETURNING name`,
        [role.name, role.label, role.description]
      );
      if (rows[0]) newRoles.add(role.name);
    }

    const newPermissions = new Set();
    for (const [key, description] of Object.entries(PERMISSIONS)) {
      const { rows } = await db.query(
        `INSERT INTO permissions (key, description) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET description = EXCLUDED.description
         RETURNING (xmax = 0) AS inserted`,
        [key, description]
      );
      if (rows[0].inserted) newPermissions.add(key);
    }

    // Defaults are given once: to a role when it is created, and for a permission when it
    // first appears. A permission staff later took away is not given back on re-seeding.
    for (const [roleName, keys] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      for (const key of keys) {
        if (!newRoles.has(roleName) && !newPermissions.has(key)) continue;
        await db.query(
          `INSERT INTO role_permissions (role_id, permission_key)
           SELECT id, $2 FROM roles WHERE name = $1
           ON CONFLICT DO NOTHING`,
          [roleName, key]
        );
      }
    }

    const appTexts = await seedAppTexts(db);
    console.log(`app text translations added: ${appTexts}`);

    const email = process.env.SEED_ADMIN_EMAIL;
    const password = process.env.SEED_ADMIN_PASSWORD;
    if (email && password) {
      const { rows } = await db.query(
        `INSERT INTO users (role_id, email, password_hash, first_name, last_name, status, email_verified_at)
         SELECT id, $1, $2, 'System', 'Admin', 'active', NOW() FROM roles WHERE name = 'admin'
         ON CONFLICT (LOWER(email)) DO NOTHING
         RETURNING id`,
        [email, await hashPassword(password)]
      );
      if (rows[0]) {
        await db.query("INSERT INTO user_preferences (user_id) VALUES ($1)", [rows[0].id]);
        console.log(`created admin ${email}`);
      } else {
        console.log(`admin ${email} already exists`);
      }
    } else {
      console.log("SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD not set; skipping admin user.");
    }
  });
  console.log("Seed complete.");
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
