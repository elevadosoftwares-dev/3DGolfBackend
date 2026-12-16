const multer = require("multer");
const { tmpDir } = require("../lib/storage");
const { MAX_UPLOAD_BYTES, MAX_EVIDENCE_BYTES } = require("../lib/fileTypes");
const { AppError, badRequest } = require("../lib/errors");

/**
 * Parses multipart/form-data with one file in the field "file" (into req.file, on disk
 * in the temp folder) and turns parser errors into API errors. Per-kind size limits and
 * type checks happen afterwards in the service. The parser stops reading past maxBytes.
 */
function singleFileUpTo(maxBytes) {
  const upload = multer({ dest: tmpDir, limits: { fileSize: maxBytes, files: 1, fields: 10 } });
  return (req, res, next) =>
    upload.single("file")(req, res, (err) => {
      if (!err) return next();
      if (err.code === "LIMIT_FILE_SIZE") {
        return next(new AppError(413, "FILE_TOO_LARGE", `Files can be at most ${Math.floor(maxBytes / 1048576)} MB`));
      }
      if (err instanceof multer.MulterError) return next(badRequest("INVALID_UPLOAD", err.message));
      next(err);
    });
}
const singleFile = singleFileUpTo(MAX_UPLOAD_BYTES);
/** Student evidence uploads (photos and videos): a lower ceiling than staff uploads. */
const evidenceFile = singleFileUpTo(MAX_EVIDENCE_BYTES);

/** Use after singleFile on routes where the file is required. */
const requireFile = (req, res, next) => {
  if (!req.file) throw badRequest("FILE_REQUIRED", 'Attach the file in a form field named "file"');
  next();
};

module.exports = { singleFile, evidenceFile, requireFile };
