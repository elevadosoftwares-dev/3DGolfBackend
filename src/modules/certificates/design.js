// Certificate designs: where the printed details go on the client's own design.
// Positions are percentages of the page (x across from the left, y down from the top,
// measured to the middle of the text), so they work for any page size.

/** The details that can be printed, in the order the admin screen lists them. */
const DESIGN_FIELDS = ["studentName", "credentialName", "courseTitle", "awardedAt", "expiresAt", "certificateNumber", "qrCode"];

const DEFAULT_LAYOUT = {
  textColor: "#1F2328",
  // "Awarded: 12 March 2026" rather than just the date (off when the design prints its own labels).
  showLabels: true,
  fields: {
    studentName: { show: true, x: 50, y: 45, size: 32, align: "center", bold: true },
    credentialName: { show: true, x: 50, y: 58, size: 18, align: "center", bold: true },
    courseTitle: { show: false, x: 50, y: 65, size: 12, align: "center", bold: false },
    awardedAt: { show: true, x: 25, y: 85, size: 12, align: "center", bold: false },
    expiresAt: { show: false, x: 50, y: 85, size: 12, align: "center", bold: false },
    certificateNumber: { show: true, x: 75, y: 85, size: 11, align: "center", bold: false },
    // size = width of the code in points
    qrCode: { show: false, x: 90, y: 82, size: 64 },
  },
};

/** A stored layout with every missing value filled from the defaults. */
function fullLayout(stored) {
  const s = stored ?? {};
  return {
    textColor: s.textColor ?? DEFAULT_LAYOUT.textColor,
    showLabels: s.showLabels ?? DEFAULT_LAYOUT.showLabels,
    fields: Object.fromEntries(DESIGN_FIELDS.map((k) => [k, { ...DEFAULT_LAYOUT.fields[k], ...(s.fields?.[k] ?? {}) }])),
  };
}

module.exports = { DESIGN_FIELDS, DEFAULT_LAYOUT, fullLayout };
