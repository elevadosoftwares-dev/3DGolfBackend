// Applies every db/migrations/*.sql file that has not run yet, in filename order.
// Each file runs in its own transaction and is recorded in schema_migrations.
const fs = require("fs");
const path = require("path");
const { pool } = require("../src/config/db");

const dir = path.resolve(__dirname, "../db/migrations");

async function main() {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name VARCHAR(255) PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  const { rows } = await pool.query("SELECT name FROM schema_migrations");
  const applied = new Set(rows.map((r) => r.name));
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();

  let count = 0;
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      await client.query("COMMIT");
      console.log(`applied  ${file}`);
      count++;
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(`failed   ${file}: ${err.message}`);
      throw err;
    } finally {
      client.release();
    }
  }
  console.log(count ? `${count} migration(s) applied.` : "Database is up to date.");
}

main()
  .catch(() => (process.exitCode = 1))
  .finally(() => pool.end());
