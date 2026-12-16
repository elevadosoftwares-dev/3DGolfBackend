const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const { query, withTransaction } = require("../../config/db");
const { storage, tmpDir } = require("../../lib/storage");
const { transcribeVideo } = require("../../lib/transcribe");
const { detectFileType } = require("../../lib/fileTypes");
const { signedMediaUrl } = require("../../lib/mediaUrls");
const { audit } = require("../../lib/audit");
const { paginated } = require("../../lib/http");
const { AppError, badRequest, notFound } = require("../../lib/errors");
const { resolvePlace } = require("./folders.service");

const COLUMNS = `a.id, a.kind, a.title, a.original_name, a.mime_type, a.size_bytes, a.storage_key,
  a.created_at, a.language_code, a.folder_id, mf.name AS folder_name,
  u.id AS uploader_id, u.first_name || ' ' || u.last_name AS uploader_name`;
const FROM = `FROM media_assets a LEFT JOIN users u ON u.id = a.uploaded_by
  LEFT JOIN media_folders mf ON mf.id = a.folder_id`;

/** API shape of a media asset, with a short-lived link to view it. */
function toAsset(row) {
  const link = signedMediaUrl(row.id);
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    originalName: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    // null = Shared (lessons in any language may use it)
    languageCode: row.language_code ?? null,
    folder: row.folder_id ? { id: row.folder_id, name: row.folder_name } : null,
    url: link.url,
    urlExpiresAt: link.expiresAt,
    uploadedBy: row.uploader_id ? { id: row.uploader_id, name: row.uploader_name } : null,
    createdAt: row.created_at,
  };
}

/** Keeps a display-safe file name: no folders, no control characters. */
function cleanFileName(name) {
  // Browsers send UTF-8 names but the multipart parser may decode them as latin1.
  let decoded = name;
  try {
    const utf8 = Buffer.from(name, "latin1").toString("utf8");
    if (!utf8.includes("�")) decoded = utf8;
  } catch {
    /* keep the original */
  }
  const base = path.basename(decoded.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "");
  return (base || "file").slice(0, 255);
}

/**
 * Stores an uploaded file. `file` comes from multer (already on disk in the temp folder).
 * The type is detected from the content; `expectedKind` optionally restricts it.
 */
async function createAsset(actor, file, { title, expectedKind, purpose = "content", languageCode = null, folderId = null }, ctx) {
  try {
    // Where it goes in the library; checked before the file is stored.
    const place =
      purpose === "content" ? await resolvePlace({ query }, { languageCode, folderId }) : { languageCode: null, folderId: null };
    const type = await detectFileType(file.path);
    if (!type) {
      throw badRequest(
        "UNSUPPORTED_FILE_TYPE",
        "This file type is not supported. Upload MP4, MOV or WebM video, PDF, WebVTT captions, or PNG, JPEG or WebP images."
      );
    }
    if (expectedKind && type.kind !== expectedKind) {
      throw badRequest("WRONG_FILE_KIND", `Expected a ${expectedKind} file but received a ${type.kind}`);
    }
    if (file.size > type.maxBytes) {
      throw new AppError(413, "FILE_TOO_LARGE", `${type.kind} files can be at most ${Math.floor(type.maxBytes / 1048576)} MB`);
    }

    const id = crypto.randomUUID();
    const now = new Date();
    const key = `media/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${id}.${type.ext}`;
    await storage.put(file.path, key);

    const insert = async (db) => {
      await db.query(
        `INSERT INTO media_assets (id, kind, original_name, mime_type, size_bytes, storage_driver, storage_key, title, uploaded_by, purpose, language_code, folder_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [id, type.kind, cleanFileName(file.originalname), type.mimeType, file.size, storage.name, key, title || null, actor.id, purpose, place.languageCode, place.folderId]
      );
      const asset = await getAssetRow(db, id);
      await audit(db, {
        actor,
        action: "media.uploaded",
        entityType: "media",
        entityId: id,
        after: { kind: asset.kind, purpose, originalName: asset.original_name, sizeBytes: file.size, languageCode: place.languageCode, folderId: place.folderId },
        ctx,
      });
      return toAsset(asset);
    };
    try {
      return await withTransaction(insert);
    } catch (err) {
      await storage.remove(key); // don't leave an orphan file behind
      throw err;
    }
  } finally {
    await fs.rm(file.path, { force: true }); // no-op once moved into storage
  }
}

async function getAssetRow(db, id) {
  const { rows } = await db.query(`SELECT ${COLUMNS} ${FROM} WHERE a.id = $1`, [id]);
  return rows[0];
}

/**
 * Library files. `language`: a language code or "shared"; `folderId`: a folder, or "root"
 * for files directly in the language (in no folder). Without `folderId`, files in every
 * folder of the language are listed (e.g. a search). `usableIn`: only files a lesson in
 * that language may use (that language or Shared).
 */
async function listAssets({ kind, q, language, folderId, usableIn, page, pageSize }) {
  const where = ["a.purpose = 'content'"];
  const values = [];
  if (language === "shared") where.push("a.language_code IS NULL");
  else if (language) {
    values.push(language);
    where.push(`a.language_code = $${values.length}`);
  }
  if (usableIn) {
    values.push(usableIn);
    where.push(`(a.language_code IS NULL OR a.language_code = $${values.length})`);
  }
  if (folderId === "root") where.push("a.folder_id IS NULL");
  else if (folderId) {
    values.push(folderId);
    where.push(`a.folder_id = $${values.length}`);
  }
  if (kind) {
    values.push(kind);
    where.push(`a.kind = $${values.length}`);
  }
  if (q) {
    values.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    where.push(`(a.original_name ILIKE $${values.length} OR a.title ILIKE $${values.length})`);
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (await query(`SELECT COUNT(*)::int AS n FROM media_assets a ${whereSql}`, values)).rows[0].n;
  values.push(pageSize, (page - 1) * pageSize);
  const { rows } = await query(
    `SELECT ${COLUMNS} ${FROM} ${whereSql} ORDER BY a.created_at DESC, a.id
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values
  );
  return paginated(rows.map(toAsset), total, { page, pageSize });
}

/** Where an asset is used: draft lessons, course covers and published versions. */
async function getUsage(db, id) {
  const { rows } = await db.query(
    `SELECT DISTINCT c.id AS course_id, c.slug, l.id AS lesson_id, x.language_code, x.role, x.caption_language_code
     FROM (
       SELECT lesson_id, language_code, 'video' AS role, NULL::varchar AS caption_language_code FROM lesson_translations WHERE video_id = $1
       UNION ALL SELECT lesson_id, language_code, 'document', NULL FROM lesson_translations WHERE document_id = $1
       UNION ALL SELECT lesson_id, language_code, 'resource', NULL FROM lesson_resources WHERE asset_id = $1
       UNION ALL SELECT lesson_id, language_code, 'caption', caption_language_code FROM lesson_captions WHERE asset_id = $1
     ) x
     JOIN lessons l ON l.id = x.lesson_id
     JOIN course_modules m ON m.id = l.module_id
     JOIN courses c ON c.id = m.course_id
     ORDER BY c.slug`,
    [id]
  );
  const covers = await db.query("SELECT id, slug FROM courses WHERE cover_image_id = $1", [id]);
  const versions = await db.query(
    `SELECT COUNT(*)::int AS n FROM course_version_assets WHERE asset_id = $1`,
    [id]
  );
  const templates = await db.query(
    "SELECT id, name FROM certificate_templates WHERE logo_asset_id = $1 OR signature_asset_id = $1 OR design_asset_id = $1 ORDER BY name",
    [id]
  );
  const certificates = await db.query(
    "SELECT COUNT(*)::int AS n FROM certificates WHERE logo_asset_id = $1 OR signature_asset_id = $1 OR design_asset_id = $1",
    [id]
  );
  return {
    certificateTemplates: templates.rows.map((r) => ({ templateId: r.id, name: r.name })),
    issuedCertificates: certificates.rows[0].n,
    lessons: rows.map((r) => ({
      courseId: r.course_id,
      courseSlug: r.slug,
      lessonId: r.lesson_id,
      languageCode: r.language_code,
      usedAs: r.role,
      ...(r.role === "caption" && { captionLanguageCode: r.caption_language_code }),
    })),
    courseCovers: covers.rows.map((r) => ({ courseId: r.id, courseSlug: r.slug })),
    publishedVersions: versions.rows[0].n,
  };
}

async function getAsset(id) {
  const row = await getAssetRow({ query }, id);
  if (!row) throw notFound("File not found");
  return { ...toAsset(row), usage: await getUsage({ query }, id) };
}

/**
 * Draft lessons that use the file in a language other than `languageCode` (moving it
 * there would break them). Published versions keep their own reference, so they don't count.
 */
async function lessonsInOtherLanguages(db, id, languageCode) {
  const usage = await getUsage(db, id);
  return usage.lessons.filter((l) => (l.usedAs === "caption" ? l.captionLanguageCode : l.languageCode) !== languageCode);
}

/** Renames (`title`) and/or moves a file (`folderId`, or `languageCode` for a language's top level). */
async function updateAsset(actor, id, input, ctx) {
  return withTransaction(async (db) => {
    const before = await getAssetRow(db, id);
    if (!before) throw notFound("File not found");
    const changes = {};
    if (input.title !== undefined) changes.title = input.title || null;
    if (input.folderId !== undefined || input.languageCode !== undefined) {
      const place = await resolvePlace(db, { languageCode: input.languageCode ?? null, folderId: input.folderId ?? null });
      if (place.languageCode !== null && place.languageCode !== before.language_code) {
        const blocking = await lessonsInOtherLanguages(db, id, place.languageCode);
        if (blocking.length) {
          throw new AppError(
            409,
            "ASSET_LANGUAGE_IN_USE",
            "Lessons in another language use this file. Choose a different file in those lessons first, or move it to Shared.",
            { lessons: blocking }
          );
        }
      }
      changes.language_code = place.languageCode;
      changes.folder_id = place.folderId;
    }
    const keys = Object.keys(changes);
    if (keys.length) {
      await db.query(
        `UPDATE media_assets SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`,
        [id, ...keys.map((k) => changes[k])]
      );
      const moved = "folder_id" in changes;
      await audit(db, {
        actor,
        action: moved ? "media.moved" : "media.updated",
        entityType: "media",
        entityId: id,
        before: { title: before.title, languageCode: before.language_code, folderId: before.folder_id },
        after: {
          title: "title" in changes ? changes.title : before.title,
          languageCode: moved ? changes.language_code : before.language_code,
          folderId: moved ? changes.folder_id : before.folder_id,
        },
        ctx,
      });
    }
    return toAsset(await getAssetRow(db, id));
  });
}

/** Deletes a file that nothing uses. Files used by drafts or published versions are kept. */
async function deleteAsset(actor, id, ctx) {
  const key = await withTransaction(async (db) => {
    const asset = await getAssetRow(db, id);
    if (!asset) throw notFound("File not found");
    try {
      await db.query("SAVEPOINT del");
      await db.query("DELETE FROM media_assets WHERE id = $1", [id]);
    } catch (err) {
      // 23001 restrict_violation / 23503 foreign_key_violation: still referenced
      if (err.code !== "23001" && err.code !== "23503") throw err;
      await db.query("ROLLBACK TO SAVEPOINT del");
      throw new AppError(
        409,
        "ASSET_IN_USE",
        "This file is used by a course, a published version or a certificate and cannot be deleted",
        await getUsage(db, id)
      );
    }
    await audit(db, {
      actor, action: "media.deleted", entityType: "media", entityId: id,
      before: { kind: asset.kind, originalName: asset.original_name }, ctx,
    });
    return asset.storage_key;
  });
  await storage.remove(key);
}

/** Removes an asset row and its file without usage checks (e.g. a replaced profile photo). */
async function purgeAsset(id) {
  const { rows } = await query("DELETE FROM media_assets WHERE id = $1 RETURNING storage_key", [id]);
  if (rows[0]) await storage.remove(rows[0].storage_key);
}

/** Looks up an asset for streaming. Returns null if missing. */
/**
 * Speech in a video asset as WebVTT text (not saved: staff check it first).
 * @param {string} id video asset
 * @param {{ spokenLanguage: string, captionLanguage: string }} input
 */
async function autoCaptions(id, { spokenLanguage, captionLanguage }) {
  const asset = await getAssetRow({ query }, id);
  if (!asset) throw notFound("File not found");
  if (asset.kind !== "video") throw badRequest("WRONG_FILE_KIND", "Captions can only be made from a video");
  const vtt = await transcribeVideo(storage.localPath(asset.storage_key), {
    spoken: spokenLanguage,
    captions: captionLanguage,
    fileName: asset.original_name,
    mimeType: asset.mime_type,
  });
  return { vtt, captionLanguage, spokenLanguage };
}

/** Saves WebVTT text (e.g. checked automatic captions) as a caption file in the library. */
async function createCaptionFromText(actor, { text, title, languageCode, folderId }, ctx) {
  const tmp = path.join(tmpDir, `${crypto.randomUUID()}.vtt`);
  const body = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim() + "\n";
  await fs.writeFile(tmp, body, "utf8");
  const size = Buffer.byteLength(body);
  const name = `${(title || "captions").replace(/[^\p{L}\p{N} ._-]+/gu, "").trim().slice(0, 100) || "captions"}.vtt`;
  return createAsset(actor, { path: tmp, size, originalname: name }, { title, expectedKind: "caption", languageCode, folderId }, ctx);
}

async function findForServing(id) {
  const { rows } = await query(
    "SELECT id, mime_type, original_name, storage_key FROM media_assets WHERE id = $1",
    [id]
  );
  return rows[0] ?? null;
}

module.exports = { createAsset, listAssets, getAsset, updateAsset, deleteAsset, purgeAsset, findForServing, toAsset, cleanFileName, autoCaptions, createCaptionFromText };
