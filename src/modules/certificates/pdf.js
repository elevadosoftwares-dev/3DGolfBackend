// Draws a certificate as an A4 landscape PDF from the content frozen when it was issued.
const fs = require("fs/promises");
const PDFDocument = require("pdfkit");
const QRCode = require("qrcode");
const { query } = require("../../config/db");
const { storage } = require("../../lib/storage");
const { unicodeFonts } = require("../../lib/pdfFonts");
const { phrase, locale } = require("../../lib/translations");

// pdfkit can embed PNG and JPEG only; other images are left out.
const EMBEDDABLE = new Set(["image/png", "image/jpeg"]);

/** Reads an image asset for embedding, or null when it is missing or not PNG/JPEG. */
async function loadImage(assetId) {
  if (!assetId) return null;
  const { rows } = await query("SELECT mime_type, storage_key FROM media_assets WHERE id = $1", [assetId]);
  if (!rows[0] || !EMBEDDABLE.has(rows[0].mime_type)) return null;
  try {
    return await fs.readFile(storage.localPath(rows[0].storage_key));
  } catch {
    return null;
  }
}

const formatDay = (date, lang) =>
  new Date(date).toLocaleDateString(locale(lang), { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** Draws an image; a damaged file is left out (returns false) rather than failing the PDF. */
function drawImage(doc, data, x, y, opts) {
  try {
    doc.image(data, x, y, opts);
    return true;
  } catch (err) {
    console.error("Certificate image skipped:", err.message);
    return false;
  }
}

const WATERMARK = { revoked: "REVOKED", superseded: "REPLACED", sample: "SAMPLE" };

/**
 * @param {object} cert
 * @param {string} cert.number
 * @param {object} cert.content  frozen texts and branding (see certificates.service buildContent)
 * @param {Date|string} cert.awardedAt
 * @param {Date|string|null} cert.expiresAt
 * @param {string|null} cert.logoAssetId
 * @param {string|null} cert.signatureAssetId
 * @param {"revoked"|"superseded"|"sample"|null} [cert.watermark]
 * @returns {Promise<Buffer>}
 */
async function renderCertificatePdf(cert) {
  const c = cert.content;
  // Fixed labels follow the language the certificate was issued in (older ones: English).
  const lang = c.languageCode ?? "en";
  const say = (key) => phrase(lang, key);
  const [logo, signature, qr] = await Promise.all([
    loadImage(cert.logoAssetId),
    loadImage(cert.signatureAssetId),
    QRCode.toBuffer(c.verifyUrl, { margin: 1, width: 240, errorCorrectionLevel: "M" }),
  ]);

  const doc = new PDFDocument({
    size: "A4",
    layout: "landscape",
    margin: 0,
    info: { Title: `${c.heading} – ${c.studentName}`, Author: "3D Golf", Subject: c.credentialName },
  });
  unicodeFonts(doc); // names and titles in Tamil and other scripts
  const chunks = [];
  doc.on("data", (chunk) => chunks.push(chunk));
  const done = new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const W = doc.page.width; // 841.89
  const H = doc.page.height; // 595.28
  const accent = c.accentColor || "#3F8F1F";
  const ink = "#1F2328";
  const muted = "#5B636B";

  // Frame
  doc.rect(18, 18, W - 36, H - 36).lineWidth(4).strokeColor(accent).stroke();
  doc.rect(28, 28, W - 56, H - 56).lineWidth(0.75).strokeColor(accent).stroke();

  let y = 58;
  if (logo && drawImage(doc, logo, W / 2 - 90, y, { fit: [180, 64], align: "center", valign: "center" })) {
    y += 76;
  } else {
    y += 18;
  }

  const textWidth = W - 140;
  const center = (text, opts) => {
    doc.text(text, 70, y, { width: textWidth, align: "center", ...opts });
    y = doc.y;
  };
  // Shrinks the font (down to `min`) until the text fits on one line; longer text then wraps.
  const fit = (font, text, size, min, opts = {}) => {
    doc.font(font);
    let s = size;
    while (s > min && doc.fontSize(s).widthOfString(text, opts) > textWidth) s -= 1;
    return s;
  };

  const heading = c.heading.toLocaleUpperCase(locale(lang));
  doc.fillColor(accent).fontSize(fit("Helvetica-Bold", heading, 30, 20, { characterSpacing: 2 }));
  center(heading, { characterSpacing: 2 });
  y += 18;
  doc.font("Helvetica").fontSize(13).fillColor(muted);
  center(say("certifyThat"));
  y += 10;
  doc.fillColor(ink).fontSize(fit("Times-BoldItalic", c.studentName, 36, 22));
  center(c.studentName);
  doc.moveTo(W / 2 - 170, y + 4).lineTo(W / 2 + 170, y + 4).lineWidth(0.75).strokeColor("#C9CED3").stroke();
  y += 16;
  doc.font("Helvetica").fontSize(13).fillColor(muted);
  center(c.statement);
  y += 8;
  doc.fillColor(ink).fontSize(fit("Helvetica-Bold", c.credentialName, 20, 15));
  center(c.credentialName);
  if (c.courseTitle && c.courseTitle !== c.credentialName) {
    y += 4;
    doc.font("Helvetica").fontSize(11).fillColor(muted);
    center(`${say("course")}: ${c.courseTitle}`);
  }

  // Bottom row: details (left), signature (centre), QR code (right).
  const baseY = H - 168;
  doc.font("Helvetica").fontSize(10).fillColor(muted);
  const details = [
    [say("certificateId"), cert.number],
    [say("awarded"), formatDay(cert.awardedAt, lang)],
    [say("validUntil"), cert.expiresAt ? formatDay(cert.expiresAt, lang) : say("noExpiryPdf")],
  ];
  details.forEach(([label, value], i) => {
    const ly = baseY + 18 + i * 28;
    doc.font("Helvetica").fontSize(9).fillColor(muted).text(label.toLocaleUpperCase(locale(lang)), 64, ly, { characterSpacing: 1 });
    doc.font("Helvetica-Bold").fontSize(11).fillColor(ink).text(value, 64, ly + 11);
  });

  if (c.signatoryName || signature) {
    const sx = W / 2 - 110;
    if (signature) drawImage(doc, signature, sx + 30, baseY + 6, { fit: [160, 52], align: "center", valign: "bottom" });
    doc.moveTo(sx, baseY + 62).lineTo(sx + 220, baseY + 62).lineWidth(0.75).strokeColor("#9AA1A8").stroke();
    if (c.signatoryName) {
      doc.font("Helvetica-Bold").fontSize(11).fillColor(ink).text(c.signatoryName, sx, baseY + 68, { width: 220, align: "center" });
    }
    if (c.signatoryTitle) {
      doc.font("Helvetica").fontSize(9).fillColor(muted).text(c.signatoryTitle, sx, doc.y + 1, { width: 220, align: "center" });
    }
  }

  const qx = W - 64 - 84;
  doc.image(qr, qx, baseY + 4, { width: 84 });
  doc.font("Helvetica").fontSize(7.5).fillColor(muted)
    .text(say("verifyCertificate"), qx - 60, baseY + 92, { width: 144, align: "right" })
    .text(c.verifyUrl, qx - 100, doc.y + 1, { width: 184, align: "right" });

  if (c.footerText) {
    doc.font("Helvetica").fontSize(8).fillColor(muted).text(c.footerText, 70, H - 48, { width: W - 140, align: "center" });
  }

  const mark = WATERMARK[cert.watermark];
  if (mark) {
    doc.save();
    doc.rotate(-24, { origin: [W / 2, H / 2] });
    doc.font("Helvetica-Bold").fontSize(110).fillColor("#D23C3C").fillOpacity(0.18)
      .text(mark, 0, H / 2 - 60, { width: W, align: "center" });
    doc.restore();
  }

  doc.end();
  return done;
}

module.exports = { renderCertificatePdf };
