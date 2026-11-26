const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { singleFile, requireFile } = require("../../middleware/upload");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const media = require("./media.service");

// Media library: videos, PDFs, captions and images. Mounted at /api/admin/media.
const router = Router();
const kind = z.enum(["video", "document", "caption", "image"]);
const idParam = validate({ params: z.object({ id: f.uuid }) });

router.get(
  "/",
  requirePermission("courses.read"),
  validate({ query: paginationSchema.extend({ kind: kind.optional(), q: z.string().trim().max(100).optional() }) }),
  async (req, res) => {
    res.json(await media.listAssets(req.valid.query));
  }
);

// multipart/form-data: file (required), title (optional), kind (optional: reject other kinds)
router.post(
  "/",
  requirePermission("courses.manage"),
  singleFile,
  requireFile,
  validate({ body: z.object({ title: z.string().trim().max(200).optional(), kind: kind.optional() }) }),
  async (req, res) => {
    const { title, kind: expectedKind } = req.valid.body;
    res.status(201).json(await media.createAsset(req.user, req.file, { title, expectedKind }, requestContext(req)));
  }
);

router.get("/:id", requirePermission("courses.read"), idParam, async (req, res) => {
  res.json(await media.getAsset(req.valid.params.id));
});

router.patch(
  "/:id",
  requirePermission("courses.manage"),
  validate({ params: z.object({ id: f.uuid }), body: z.object({ title: z.string().trim().max(200).nullable() }).strict() }),
  async (req, res) => {
    res.json(await media.updateAsset(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

router.delete("/:id", requirePermission("courses.manage"), idParam, async (req, res) => {
  await media.deleteAsset(req.user, req.valid.params.id, requestContext(req));
  res.status(204).end();
});

module.exports = router;
