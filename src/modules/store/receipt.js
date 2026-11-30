// PDF receipt for a paid order.
const PDFDocument = require("pdfkit");

const money = (amountMinor, currency) => {
  const f = new Intl.NumberFormat("en-GB", { style: "currency", currency });
  return f.format(amountMinor / 10 ** f.resolvedOptions().maximumFractionDigits);
};
const day = (d, timeZone) => new Intl.DateTimeFormat("en-GB", { dateStyle: "long", timeZone }).format(new Date(d));

/**
 * @param {ReturnType<import('./orders.service').toOrder>} order
 * @param {{ timeZone?: string }} [options]
 * @returns {Promise<Buffer>}
 */
function renderReceiptPdf(order, { timeZone = "UTC" } = {}) {
  const doc = new PDFDocument({ size: "A4", margin: 56, info: { Title: `Receipt ${order.number}`, Author: "3D Golf" } });
  const chunks = [];
  doc.on("data", (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const ink = "#1F2328";
  const muted = "#5B636B";
  const accent = "#3F8F1F";
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const width = right - left;

  doc.fillColor(accent).font("Helvetica-Bold").fontSize(22).text("3D Golf Decoded", left, 56);
  doc.fillColor(ink).fontSize(16).text(order.status === "refunded" ? "Receipt (refunded)" : "Receipt", left, 56, { width, align: "right" });
  doc.moveDown(2);

  const student = order.student ? `${order.student.firstName} ${order.student.lastName}`.trim() : "";
  const facts = [
    ["Order", order.number],
    ["Date paid", order.paidAt ? day(order.paidAt, timeZone) : "–"],
    ["Billed to", [student, order.student?.email].filter(Boolean).join("\n")],
    ["Payment reference", order.paymentReference ?? (order.totalMinor === 0 ? "Free with coupon" : "–")],
  ];
  doc.font("Helvetica").fontSize(10);
  for (const [label, value] of facts) {
    const y = doc.y;
    doc.fillColor(muted).text(label, left, y, { width: 140 });
    doc.fillColor(ink).text(value, left + 150, y, { width: width - 150 });
    doc.moveDown(0.6);
  }

  doc.moveDown(1);
  const tableTop = doc.y;
  doc.font("Helvetica-Bold").fillColor(ink).text("Course", left, tableTop, { width: width - 130 });
  doc.text("Amount", right - 120, tableTop, { width: 120, align: "right" });
  doc.moveTo(left, doc.y + 4).lineTo(right, doc.y + 4).strokeColor("#D0D7DE").stroke();
  doc.moveDown(0.8);
  doc.font("Helvetica");
  for (const i of order.items) {
    const y = doc.y;
    doc.fillColor(ink).text(i.title, left, y, { width: width - 130 });
    const afterTitle = doc.y;
    doc.text(money(i.unitAmountMinor, order.currency), right - 120, y, { width: 120, align: "right" });
    doc.y = Math.max(afterTitle, doc.y);
    if (i.discountMinor > 0) {
      const y2 = doc.y;
      doc.fillColor(muted).text(`Coupon ${order.couponCode ?? ""}`.trim(), left + 12, y2, { width: width - 142 });
      doc.text(`-${money(i.discountMinor, order.currency)}`, right - 120, y2, { width: 120, align: "right" });
    }
    doc.moveDown(0.5);
  }
  doc.moveTo(left, doc.y + 2).lineTo(right, doc.y + 2).strokeColor("#D0D7DE").stroke();
  doc.moveDown(0.8);

  const totals = [
    ["Subtotal", money(order.subtotalMinor, order.currency)],
    ...(order.discountMinor ? [["Discount", `-${money(order.discountMinor, order.currency)}`]] : []),
    ...(order.taxMinor ? [["Tax", money(order.taxMinor, order.currency)]] : []),
    ["Total paid", money(order.totalMinor, order.currency)],
    ...(order.refundedMinor ? [["Refunded", `-${money(order.refundedMinor, order.currency)}`]] : []),
  ];
  for (const [label, value] of totals) {
    const y = doc.y;
    const bold = label === "Total paid";
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fillColor(ink);
    doc.text(label, right - 280, y, { width: 150, align: "right" });
    doc.text(value, right - 120, y, { width: 120, align: "right" });
    doc.moveDown(0.4);
  }

  doc.moveDown(3);
  doc.font("Helvetica").fontSize(9).fillColor(muted).text(
    "Thank you for learning with 3D Golf Decoded. Keep this receipt for your records. Card payments are processed by Stripe.",
    left,
    doc.y,
    { width }
  );
  doc.end();
  return done;
}

module.exports = { renderReceiptPdf };
