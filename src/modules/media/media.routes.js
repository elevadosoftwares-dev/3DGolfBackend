const { Router } = require("express");
const { z } = require("zod");
const validate = require("../../middleware/validate");
const { requirePermission } = require("../../middleware/authorize");
const { singleFile, requireFile } = require("../../middleware/upload");
const { requestContext, paginationSchema } = require("../../lib/http");
const f = require("../../lib/schemas");
const media = require("./media.service");
const folders = require("./folders.service");
const { captionsConfigured } = require("../../lib/transcribe");

// Media library: videos, PDFs, captions and images, filed by language and folder.
// Mounted at /api/admin/media.
const router = Router();
const kind = z.enum(["video", "document", "caption", "image"]);
const idParam = validate({ params: z.object({ id: f.uuid }) });
const languageCode = z.string().trim().max(10);
// Multipart and JSON: "" or null = Shared.
const placeLanguage = languageCode.nullish().transform((v) => v || null);
const folderName = z
  .string()
  .trim()
  .min(1, "Enter a folder name")
  .max(100)
  .refine((v) => !/[\\/]/.test(v), "Folder names can't contain / or \\");

router.get(
  "/",
  requirePermission("courses.read"),
  validate({
    query: paginationSchema.extend({
      kind: kind.optional(),
      q: z.string().trim().max(100).optional(),
      // a language code, or "shared"
      language: languageCode.optional(),
      // a folder, or "root" (files in no folder)
      folderId: z.union([f.uuid, z.literal("root")]).optional(),
      // files a lesson in this language may use: that language or Shared
      usableIn: languageCode.optional(),
    }),
  }),
  async (req, res) => {
    res.json(await media.listAssets(req.valid.query));
  }
);

// ---- folders

router.get("/folders", requirePermission("courses.read"), async (req, res) => {
  res.json(await folders.listFolders());
});

router.post(
  "/folders",
  requirePermission("courses.manage"),
  validate({ body: z.object({ name: folderName, parentId: f.uuid.nullish(), languageCode: placeLanguage }) }),
  async (req, res) => {
    res.status(201).json(await folders.createFolder(req.user, req.valid.body, requestContext(req)));
  }
);

router.patch(
  "/folders/:id",
  requirePermission("courses.manage"),
  validate({ params: z.object({ id: f.uuid }), body: z.object({ name: folderName }) }),
  async (req, res) => {
    res.json(await folders.renameFolder(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

router.delete("/folders/:id", requirePermission("courses.manage"), idParam, async (req, res) => {
  await folders.deleteFolder(req.user, req.valid.params.id, requestContext(req));
  res.status(204).end();
});

// ---- files

// multipart/form-data: file (required), title, kind (reject other kinds), languageCode
// (empty = Shared) and folderId (optional; the file takes the folder's language)
router.post(
  "/",
  requirePermission("courses.manage"),
  singleFile,
  requireFile,
  validate({
    body: z.object({
      title: z.string().trim().max(200).optional(),
      kind: kind.optional(),
      languageCode: placeLanguage,
      folderId: z.union([f.uuid, z.literal("")]).optional().transform((v) => v || null),
    }),
  }),
  async (req, res) => {
    const { title, kind: expectedKind, languageCode: lang, folderId } = req.valid.body;
    res
      .status(201)
      .json(await media.createAsset(req.user, req.file, { title, expectedKind, languageCode: lang, folderId }, requestContext(req)));
  }
);

// Whether automatic captions are set up (an OpenAI key is configured), so the editor can
// explain why the button is off instead of failing on click.
router.get("/auto-captions/status", requirePermission("courses.read"), (req, res) => {
  res.json({ available: captionsConfigured() });
});

// Automatic captions: WebVTT text from a video's speech, returned for checking (not saved).
// Can take a few minutes for long videos.
router.post(
  "/:id/auto-captions",
  requirePermission("courses.manage"),
  validate({
    params: z.object({ id: f.uuid }),
    body: z.object({ spokenLanguage: f.languageCode, captionLanguage: f.languageCode }).strict(),
  }),
  async (req, res) => {
    req.setTimeout?.(20 * 60 * 1000);
    res.json(await media.autoCaptions(req.valid.params.id, req.valid.body));
  }
);
// Saves checked caption text as a WebVTT file in the library.
router.post(
  "/captions",
  requirePermission("courses.manage"),
  validate({
    body: z.object({
      text: z.string().max(2 * 1024 * 1024).refine((t) => /^\uFEFF?WEBVTT(\s|$)/.test(t), "Captions must start with WEBVTT"),
      title: z.string().trim().max(200).optional(),
      languageCode: placeLanguage,
      folderId: f.uuid.nullable().optional(),
    }).strict(),
  }),
  async (req, res) => {
    const { text, title, languageCode, folderId } = req.valid.body;
    res.status(201).json(await media.createCaptionFromText(req.user, { text, title, languageCode, folderId: folderId ?? null }, requestContext(req)));
  }
);

router.get("/:id", requirePermission("courses.read"), idParam, async (req, res) => {
  res.json(await media.getAsset(req.valid.params.id));
});

// Rename (`title`) and/or move: `folderId` (a folder) or `languageCode` + `folderId: null`
// (the top level of a language; null = Shared).
router.patch(
  "/:id",
  requirePermission("courses.manage"),
  validate({
    params: z.object({ id: f.uuid }),
    body: z
      .object({
        title: z.string().trim().max(200).nullable().optional(),
        folderId: f.uuid.nullable().optional(),
        languageCode: languageCode.nullable().optional().transform((v) => (v === "" ? null : v)),
      })
      .strict()
      .refine((b) => Object.keys(b).length > 0, "Nothing to change"),
  }),
  async (req, res) => {
    res.json(await media.updateAsset(req.user, req.valid.params.id, req.valid.body, requestContext(req)));
  }
);

router.delete("/:id", requirePermission("courses.manage"), idParam, async (req, res) => {
  await media.deleteAsset(req.user, req.valid.params.id, requestContext(req));
  res.status(204).end();
});

module.exports = router;
