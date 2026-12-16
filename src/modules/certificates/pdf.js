// Draws a certificate as an A4 landscape PDF from the content frozen when it was issued.
const fs = require("fs/promises");
const PDFDocument = require("pdfkit");
const { PDFDocument: PdfLib } = require("pdf-lib");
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

/** The design file behind a certificate: { type: "image" | "pdf", data } or null. */
async function loadDesign(assetId) {
  if (!assetId) return null;
  const { rows } = await query("SELECT mime_type, storage_key FROM media_assets WHERE id = $1", [assetId]);
  const a = rows[0];
  if (!a || (!EMBEDDABLE.has(a.mime_type) && a.mime_type !== "application/pdf")) return null;
  try {
    const data = await fs.readFile(storage.localPath(a.storage_key));
    return { type: a.mime_type === "application/pdf" ? "pdf" : "image", data };
  } catch {
    return null;
  }
}

/** Collects a pdfkit document into a Buffer. */
function collect(doc) {
  const chunks = [];
  doc.on("data", (chunk) => chunks.push(chunk));
  return new Promise((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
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
 * @param {string|null} [cert.designAssetId] the template's own design, when content.design is set
 * @param {"revoked"|"superseded"|"sample"|null} [cert.watermark]
 * @returns {Promise<Buffer>}
 */
async function renderCertificatePdf(cert) {
  if (cert.content.design && cert.designAssetId) {
    const design = await loadDesign(cert.designAssetId);
    // A missing or unreadable design falls back to the built-in layout rather than failing.
    if (design) {
      try {
        return await renderOnDesign(cert, design);
      } catch (err) {
        console.error("Certificate design skipped:", err.message);
      }
    }
  }
  return renderBuiltIn(cert);
}

/** Draws the watermark (REVOKED, REPLACED, SAMPLE) across the page. */
function drawWatermark(doc, watermark) {
  const mark = WATERMARK[watermark];
  if (!mark) return;
  const W = doc.page.width;
  const H = doc.page.height;
  doc.save();
  doc.rotate(-24, { origin: [W / 2, H / 2] });
  doc.font("Helvetica-Bold").fontSize(Math.round(W * 0.13)).fillColor("#D23C3C").fillOpacity(0.18)
    .text(mark, 0, H / 2 - W * 0.07, { width: W, align: "center" });
  doc.restore();
}

/**
 * The client's own design with the details printed where the layout says. An image design
 * is drawn as the page (A4 width on its long side, its own proportions). A PDF design keeps
 * its first page: the details are drawn on a transparent page of the same size and laid
 * over it, so the design stays sharp vector artwork.
 */
async function renderOnDesign(cert, design) {
  const c = cert.content;
  const L = c.design;
  const lang = c.languageCode ?? "en";
  const say = (key) => phrase(lang, key);

  let W;
  let H;
  let background = null;
  if (design.type === "pdf") {
    const src = await PdfLib.load(design.data, { ignoreEncryption: true });
    const page = src.getPage(0);
    ({ width: W, height: H } = page.getSize());
    background = src;
  } else {
    const probe = new PDFDocument({ autoFirstPage: false });
    const img = probe.openImage(design.data);
    const long = 841.89;
    if (img.width >= img.height) [W, H] = [long, (long * img.height) / img.width];
    else [W, H] = [(long * img.width) / img.height, long];
  }

  const doc = new PDFDocument({
    size: [W, H],
    margin: 0,
    info: { Title: `${c.heading} – ${c.studentName}`, Author: "3D Golf", Subject: c.credentialName },
  });
  unicodeFonts(doc);
  const done = collect(doc);
  if (design.type === "image") doc.image(design.data, 0, 0, { width: W, height: H });

  const color = L.textColor || "#1F2328";
  const labelled = (key, value) => (L.showLabels ? `${say(key)}: ${value}` : value);
  const texts = {
    studentName: c.studentName,
    credentialName: c.credentialName,
    courseTitle: c.courseTitle,
    awardedAt: labelled("awarded", formatDay(cert.awardedAt, lang)),
    expiresAt: labelled("validUntil", cert.expiresAt ? formatDay(cert.expiresAt, lang) : say("noExpiryPdf")),
    certificateNumber: labelled("certificateId", cert.number),
  };
  const edge = W * 0.03;
  for (const [key, text] of Object.entries(texts)) {
    const f = L.fields?.[key];
    if (!f?.show || !text) continue;
    const x = (f.x / 100) * W;
    const y = (f.y / 100) * H;
    // The box the text may use: centred on x, or starting / ending at x.
    let left;
    let width;
    if (f.align === "left") [left, width] = [x, W - edge - x];
    else if (f.align === "right") [left, width] = [edge, x - edge];
    else {
      const half = Math.min(x - edge, W - edge - x);
      [left, width] = [x - half, half * 2];
    }
    width = Math.max(width, 40);
    const font = f.bold ? "Helvetica-Bold" : "Helvetica";
    doc.font(font);
    // Shrink long text (down to 60%) to keep it on one line.
    let size = f.size;
    while (size > f.size * 0.6 && doc.fontSize(size).widthOfString(text) > width) size -= 0.5;
    doc.fontSize(size).fillColor(color).text(text, left, y - size * 0.6, { width, align: f.align, lineBreak: true });
  }

  const qr = L.fields?.qrCode;
  if (qr?.show) {
    const png = await QRCode.toBuffer(c.verifyUrl, { margin: 1, width: 240, errorCorrectionLevel: "M" });
    doc.image(png, (qr.x / 100) * W - qr.size / 2, (qr.y / 100) * H - qr.size / 2, { width: qr.size });
  }
  drawWatermark(doc, cert.watermark);
  doc.end();
  const overlay = await done;
  if (!background) return overlay;

  const out = await PdfLib.create();
  out.setTitle(`${c.heading} – ${c.studentName}`);
  out.setAuthor("3D Golf");
  const page = out.addPage([W, H]);
  const [bg] = await out.embedPdf(background, [0]);
  const [top] = await out.embedPdf(await PdfLib.load(overlay), [0]);
  page.drawPage(bg, { x: 0, y: 0, width: W, height: H });
  page.drawPage(top, { x: 0, y: 0, width: W, height: H });
  return Buffer.from(await out.save());
}

/** The built-in layout: A4 landscape, frame, logo, texts, signature and QR code. */
async function renderBuiltIn(cert) {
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

  drawWatermark(doc, cert.watermark);

  doc.end();
  return done;
}

module.exports = { renderCertificatePdf };
