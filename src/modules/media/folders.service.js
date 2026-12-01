// Media library folders. The top level is virtual: one place per language (files with that
// language_code) plus Shared (language_code NULL). Staff create folders inside those; a
// folder's language comes from where it was created and never changes.
const { query, withTransaction } = require("../../config/db");
const { audit } = require("../../lib/audit");
const { AppError, badRequest, notFound } = require("../../lib/errors");

const MAX_DEPTH = 5;
const fieldError = (code, message, field) => badRequest(code, message, [{ location: "body", field, message }]);

function toFolder(r) {
  return {
    id: r.id,
    parentId: r.parent_id,
    languageCode: r.language_code,
    name: r.name,
    fileCount: r.file_count ?? 0,
    folderCount: r.folder_count ?? 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function getFolderRow(db, id) {
  const { rows } = await db.query(
    `SELECT f.*,
       (SELECT COUNT(*)::int FROM media_assets a WHERE a.folder_id = f.id) AS file_count,
       (SELECT COUNT(*)::int FROM media_folders c WHERE c.parent_id = f.id) AS folder_count
     FROM media_folders f WHERE f.id = $1`,
    [id]
  );
  return rows[0] ?? null;
}

async function assertLanguage(db, code, field) {
  const { rows } = await db.query("SELECT is_active FROM languages WHERE code = $1", [code]);
  if (!rows[0]?.is_active) throw fieldError("LANGUAGE_NOT_AVAILABLE", `Language "${code}" does not exist or is not active`, field);
}

/**
 * Where a file goes: a folder (its language comes with it) or the top level of a language
 * (`languageCode`, null = Shared). Sending both is allowed when they agree.
 * @returns {Promise<{ languageCode: string | null, folderId: string | null }>}
 */
async function resolvePlace(db, { languageCode = null, folderId = null }) {
  if (folderId) {
    const folder = await getFolderRow(db, folderId);
    if (!folder) throw fieldError("FOLDER_NOT_FOUND", "Folder not found", "folderId");
    if (languageCode && languageCode !== folder.language_code) {
      throw fieldError("FOLDER_LANGUAGE_MISMATCH", "This folder belongs to another language", "languageCode");
    }
    return { languageCode: folder.language_code, folderId };
  }
  if (languageCode) await assertLanguage(db, languageCode, "languageCode");
  return { languageCode: languageCode || null, folderId: null };
}

/**
 * The library tree: every language (with how many files it has, in total and at its top
 * level), Shared, and all folders (flat; build the tree from `parentId`).
 */
async function listFolders() {
  const [languages, shared, folders] = await Promise.all([
    query(
      `SELECT l.code, l.name, l.native_name, l.is_active, l.is_default,
         COUNT(a.id)::int AS file_count,
         COUNT(a.id) FILTER (WHERE a.folder_id IS NULL)::int AS root_file_count,
         (SELECT COUNT(*)::int FROM media_folders f WHERE f.language_code = l.code) AS folder_count
       FROM languages l
       LEFT JOIN media_assets a ON a.language_code = l.code AND a.purpose = 'content'
       GROUP BY l.code
       ORDER BY l.is_default DESC, l.is_active DESC, l.name`
    ),
    query(
      `SELECT COUNT(*)::int AS file_count,
         COUNT(*) FILTER (WHERE folder_id IS NULL)::int AS root_file_count,
         (SELECT COUNT(*)::int FROM media_folders WHERE language_code IS NULL) AS folder_count
       FROM media_assets WHERE purpose = 'content' AND language_code IS NULL`
    ),
    query(
      `SELECT f.*,
         (SELECT COUNT(*)::int FROM media_assets a WHERE a.folder_id = f.id) AS file_count,
         (SELECT COUNT(*)::int FROM media_folders c WHERE c.parent_id = f.id) AS folder_count
       FROM media_folders f
       ORDER BY LOWER(f.name), f.id`
    ),
  ]);
  return {
    languages: languages.rows.map((r) => ({
      code: r.code,
      name: r.name,
      nativeName: r.native_name,
      isActive: r.is_active,
      isDefault: r.is_default,
      fileCount: r.file_count,
      rootFileCount: r.root_file_count,
      folderCount: r.folder_count,
    })),
    shared: { fileCount: shared.rows[0].file_count, rootFileCount: shared.rows[0].root_file_count, folderCount: shared.rows[0].folder_count },
    folders: folders.rows.map(toFolder),
  };
}

const nameTaken = (err) => err.code === "23505" && /media_folders_name_unique/.test(err.constraint || "");
const takenError = () => fieldError("FOLDER_EXISTS", "A folder with this name is already here", "name");

async function createFolder(actor, { name, parentId = null, languageCode = null }, ctx) {
  return withTransaction(async (db) => {
    let language = languageCode || null;
    if (parentId) {
      const parent = await getFolderRow(db, parentId);
      if (!parent) throw fieldError("FOLDER_NOT_FOUND", "Folder not found", "parentId");
      if (languageCode && languageCode !== parent.language_code) {
        throw fieldError("FOLDER_LANGUAGE_MISMATCH", "The parent folder belongs to another language", "languageCode");
      }
      language = parent.language_code;
      const { rows } = await db.query(
        `WITH RECURSIVE up AS (SELECT id, parent_id, 1 AS depth FROM media_folders WHERE id = $1
           UNION ALL SELECT f.id, f.parent_id, up.depth + 1 FROM media_folders f JOIN up ON f.id = up.parent_id)
         SELECT MAX(depth)::int AS depth FROM up`,
        [parentId]
      );
      if (rows[0].depth >= MAX_DEPTH) throw fieldError("FOLDER_TOO_DEEP", `Folders can be at most ${MAX_DEPTH} levels deep`, "parentId");
    } else if (language) {
      await assertLanguage(db, language, "languageCode");
    }
    let id;
    try {
      await db.query("SAVEPOINT f");
      id = (
        await db.query(
          "INSERT INTO media_folders (parent_id, language_code, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id",
          [parentId, language, name, actor.id]
        )
      ).rows[0].id;
    } catch (err) {
      if (!nameTaken(err)) throw err;
      await db.query("ROLLBACK TO SAVEPOINT f");
      throw takenError();
    }
    await audit(db, {
      actor, action: "media.folder_created", entityType: "media_folder", entityId: id,
      after: { name, parentId, languageCode: language }, ctx,
    });
    return toFolder(await getFolderRow(db, id));
  });
}

async function renameFolder(actor, id, { name }, ctx) {
  return withTransaction(async (db) => {
    const before = await getFolderRow(db, id);
    if (!before) throw notFound("Folder not found");
    try {
      await db.query("SAVEPOINT f");
      await db.query("UPDATE media_folders SET name = $2 WHERE id = $1", [id, name]);
    } catch (err) {
      if (!nameTaken(err)) throw err;
      await db.query("ROLLBACK TO SAVEPOINT f");
      throw takenError();
    }
    if (before.name !== name) {
      await audit(db, {
        actor, action: "media.folder_renamed", entityType: "media_folder", entityId: id,
        before: { name: before.name }, after: { name }, ctx,
      });
    }
    return toFolder(await getFolderRow(db, id));
  });
}

/** Deletes an empty folder. */
async function deleteFolder(actor, id, ctx) {
  await withTransaction(async (db) => {
    const folder = await getFolderRow(db, id);
    if (!folder) throw notFound("Folder not found");
    if (folder.file_count || folder.folder_count) {
      throw new AppError(409, "FOLDER_NOT_EMPTY", "Move or delete the files and folders inside first", {
        fileCount: folder.file_count,
        folderCount: folder.folder_count,
      });
    }
    await db.query("DELETE FROM media_folders WHERE id = $1", [id]);
    await audit(db, {
      actor, action: "media.folder_deleted", entityType: "media_folder", entityId: id,
      before: { name: folder.name, parentId: folder.parent_id, languageCode: folder.language_code }, ctx,
    });
  });
}

module.exports = { resolvePlace, listFolders, createFolder, renameFolder, deleteFolder, MAX_DEPTH };
