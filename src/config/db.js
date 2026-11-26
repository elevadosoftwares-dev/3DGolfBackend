const { Pool } = require("pg");
const env = require("./env");

const pool = new Pool({
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  ssl: env.DB_SSL === "true" ? { rejectUnauthorized: true } : false,
  max: 10,
});

pool.on("error", (err) => console.error("Unexpected Postgres pool error", err));

/** Run a query on the shared pool. */
function query(text, params) {
  return pool.query(text, params);
}

/**
 * Run `fn(client)` inside a transaction; rolls back on any thrown error.
 * `client.afterCommit(task)` queues work (such as an email) that should only happen once the
 * change is saved; tasks run after COMMIT and their failures are logged, never thrown.
 */
async function withTransaction(fn) {
  const client = await pool.connect();
  const tasks = [];
  client.afterCommit = (task) => tasks.push(task);
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    for (const task of tasks) {
      try {
        await task();
      } catch (err) {
        console.error("After-commit task failed:", err);
      }
    }
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    delete client.afterCommit;
    client.release();
  }
}

module.exports = { pool, query, withTransaction };
