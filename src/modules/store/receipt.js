// PDF receipt for a paid order.
const PDFDocument = require("pdfkit");
const { unicodeFonts } = require("../../lib/pdfFonts");
const { phrase, locale } = require("../../lib/translations");

/**
 * @param {ReturnType<import('./orders.service').toOrder>} order
 * @param {{ timeZone?: string, lang?: string }} [options]  lang: the student's language for labels, dates and amounts
 * @returns {Promise<Buffer>}
 */
function renderReceiptPdf(order, { timeZone = "UTC", lang = "en" } = {}) {
  const say = (key) => phrase(lang, key);
  const money = (amountMinor, currency) => {
    const f = new Intl.NumberFormat(locale(lang), { style: "currency", currency });
    return f.format(amountMinor / 10 ** f.resolvedOptions().maximumFractionDigits);
  };
  const day = (d, tz) => new Intl.DateTimeFormat(locale(lang), { dateStyle: "long", timeZone: tz }).format(new Date(d));
  const doc = new PDFDocument({ size: "A4", margin: 56, info: { Title: `Receipt ${order.number}`, Author: "3D Golf" } });
  unicodeFonts(doc); // student names and course titles in Tamil and other scripts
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
  doc.fillColor(ink).fontSize(16).text(order.status === "refunded" ? say("receiptRefunded") : say("receipt"), left, 56, { width, align: "right" });
  doc.moveDown(2);

  const student = order.student ? `${order.student.firstName} ${order.student.lastName}`.trim() : "";
  const facts = [
    [say("order"), order.number],
    [say("datePaid"), order.paidAt ? day(order.paidAt, timeZone) : "–"],
    [say("billedTo"), [student, order.student?.email].filter(Boolean).join("\n")],
    [say("paymentReference"), order.paymentReference ?? (order.totalMinor === 0 ? say("freeWithCoupon") : "–")],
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
  doc.font("Helvetica-Bold").fillColor(ink).text(say("course"), left, tableTop, { width: width - 130 });
  doc.text(say("amount"), right - 120, tableTop, { width: 120, align: "right" });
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
      doc.fillColor(muted).text(`${say("coupon")} ${order.couponCode ?? ""}`.trim(), left + 12, y2, { width: width - 142 });
      doc.text(`-${money(i.discountMinor, order.currency)}`, right - 120, y2, { width: 120, align: "right" });
    }
    doc.moveDown(0.5);
  }
  doc.moveTo(left, doc.y + 2).lineTo(right, doc.y + 2).strokeColor("#D0D7DE").stroke();
  doc.moveDown(0.8);

  const totals = [
    [say("subtotal"), money(order.subtotalMinor, order.currency)],
    ...(order.discountMinor ? [[say("discount"), `-${money(order.discountMinor, order.currency)}`]] : []),
    ...(order.taxMinor ? [[say("tax"), money(order.taxMinor, order.currency)]] : []),
    [say("totalPaid"), money(order.totalMinor, order.currency)],
    ...(order.refundedMinor ? [[say("refunded"), `-${money(order.refundedMinor, order.currency)}`]] : []),
  ];
  for (const [label, value] of totals) {
    const y = doc.y;
    const bold = label === say("totalPaid");
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fillColor(ink);
    doc.text(label, right - 280, y, { width: 150, align: "right" });
    doc.text(value, right - 120, y, { width: 120, align: "right" });
    doc.moveDown(0.4);
  }

  doc.moveDown(3);
  doc.font("Helvetica").fontSize(9).fillColor(muted).text(
    say("receiptFooter"),
    left,
    doc.y,
    { width }
  );
  doc.end();
  return done;
}

module.exports = { renderReceiptPdf };
