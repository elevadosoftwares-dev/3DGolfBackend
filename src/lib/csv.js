// CSV export helpers (RFC 4180, opened correctly by Excel).

/** Cells starting with these characters are run as formulas by spreadsheet apps. */
const FORMULA_START = /^[=+\-@\t\r]/;

function cell(value) {
  if (value === null || value === undefined) return "";
  let text = value instanceof Date ? value.toISOString() : String(value);
  if (typeof value === "string" && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Rows (arrays of values) to CSV text with a BOM so Excel reads UTF-8 names correctly. */
const toCsv = (rows) => `﻿${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;

/** Sends CSV text as a file download. */
function sendCsv(res, filename, csv) {
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="${filename}"`);
  res.set("Cache-Control", "no-store");
  res.send(csv);
}

/** e.g. enrolments-2026-11-25.csv */
const datedFilename = (prefix) => `${prefix}-${new Date().toISOString().slice(0, 10)}.csv`;

module.exports = { toCsv, sendCsv, datedFilename };
