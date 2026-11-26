/** True if `tz` is an IANA time zone this Node build recognises (e.g. "Europe/London", "UTC"). */
function isValidTimezone(tz) {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** True if the language exists and is enabled. */
async function isActiveLanguage(db, code) {
  const { rowCount } = await db.query("SELECT 1 FROM languages WHERE code = $1 AND is_active", [code]);
  return rowCount > 0;
}

module.exports = { isValidTimezone, isActiveLanguage };
