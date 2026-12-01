// Applies every db/migrations/*.sql file that has not run yet, in filename order.
// Each file runs in its own transaction and is recorded in schema_migrations.
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");
const env = require("../src/config/env");
const { pool } = require("../src/config/db");

const dir = path.resolve(__dirname, "../db/migrations");

// Creates DB_NAME when it doesn't exist yet (connects to the "postgres" database to do it).
async function ensureDatabase() {
  const admin = new Client({
    host: env.DB_HOST,
    port: env.DB_PORT,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: "postgres",
    ssl: env.DB_SSL === "true" ? { rejectUnauthorized: true } : false,
  });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [env.DB_NAME]);
    if (rowCount) return;
    await admin.query(`CREATE DATABASE "${env.DB_NAME.replace(/"/g, '""')}"`);
    console.log(`created  database ${env.DB_NAME}`);
  } finally {
    await admin.end();
  }
}

async function main() {
  await ensureDatabase();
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
  .catch((err) => {
    // A refused connection is an AggregateError with an empty message.
    const reason = err.message || (err.code === "ECONNREFUSED" ? `can't reach PostgreSQL at ${env.DB_HOST}:${env.DB_PORT}` : err.code);
    console.error(`Migration stopped: ${reason}`);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
