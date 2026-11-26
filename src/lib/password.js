const bcrypt = require("bcryptjs");

const COST = 12;
// Pre-computed hash used to keep login timing the same when the email does not exist.
const DUMMY_HASH = bcrypt.hashSync("dummy-password-for-timing", COST);

const hashPassword = (plain) => bcrypt.hash(plain, COST);

/** Compares against a dummy hash when `hash` is null so response time does not reveal whether an account exists. */
async function verifyPassword(plain, hash) {
  const ok = await bcrypt.compare(plain, hash || DUMMY_HASH);
  return Boolean(hash) && ok;
}

module.exports = { hashPassword, verifyPassword };
