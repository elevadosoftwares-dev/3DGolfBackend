const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const env = require("../../config/env");
const { verifyMediaSignature } = require("../../lib/mediaUrls");
const { storage } = require("../../lib/storage");
const { forbidden, notFound } = require("../../lib/errors");
const f = require("../../lib/schemas");
const { findForServing } = require("./media.service");

// Streams a file from a signed link. Mounted at /api/media (no login: the signature
// is the permission). Supports HTTP Range requests, so videos can seek.
const router = Router();

// The admin and student apps show PDFs inline in a frame, so they (and only they) may frame files.
const frameAncestors = [
  "'self'",
  ...new Set([...env.corsOrigins, env.ADMIN_APP_URL, env.USER_APP_URL].map((u) => {
    try { return new URL(u).origin; } catch { return null; }
  }).filter(Boolean)),
].join(" ");

router.get(
  "/:id",
  validate({
    params: z.object({ id: f.uuid }),
    query: z.object({
      exp: z.coerce.number().int(),
      dl: z.enum(["0", "1"]).default("0"),
      sig: z.string().max(100),
    }),
  }),
  async (req, res) => {
    const { id } = req.valid.params;
    const { exp, dl, sig } = req.valid.query;
    if (!verifyMediaSignature(id, exp, Number(dl), sig)) {
      throw forbidden("MEDIA_LINK_EXPIRED", "This link has expired. Reload the page to get a new one.");
    }
    const asset = await findForServing(id);
    if (!asset) throw notFound("File not found");

    const name = encodeURIComponent(asset.original_name);
    const ascii = asset.original_name.replace(/[^\x20-\x7e]|["\\]/g, "_");
    res.set({
      // Media is embedded by the admin and student apps on other origins.
      "Cross-Origin-Resource-Policy": "cross-origin",
      "Cache-Control": `private, max-age=${Math.max(0, exp - Math.floor(Date.now() / 1000))}`,
      "Content-Type": asset.mime_type,
      "Content-Disposition": `${dl === "1" ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${name}`,
    });
    // Keep helmet's policy but swap its frame-ancestors 'self' for the app origins.
    const csp = String(res.get("Content-Security-Policy") || "")
      .split(";").map((d) => d.trim()).filter((d) => d && !d.startsWith("frame-ancestors"));
    res.set("Content-Security-Policy", [...csp, `frame-ancestors ${frameAncestors}`].join(";"));
    res.removeHeader("X-Frame-Options");
    res.sendFile(storage.localPath(asset.storage_key), { dotfiles: "allow" }, (err) => {
      if (err && !res.headersSent) res.status(err.status === 404 ? 404 : 500).json({
        error: { code: err.status === 404 ? "NOT_FOUND" : "INTERNAL_ERROR", message: "File could not be read" },
      });
    });
  }
);

module.exports = router;
