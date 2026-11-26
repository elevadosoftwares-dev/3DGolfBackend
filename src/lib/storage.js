// File storage for uploads. Every driver exposes the same three functions, so moving
// to S3 / Cloudflare R2 later means adding a driver here, not changing the modules.
//
//   put(tempPath, key)  -> moves an uploaded temp file into storage under `key`
//   localPath(key)      -> absolute path to stream from (local driver only)
//   remove(key)         -> deletes the file; missing files are ignored
const fs = require("fs/promises");
const path = require("path");
const env = require("../config/env");

const root = env.storageLocalDir;
const tmpDir = path.join(root, "tmp");

/** Resolves `key` inside the storage root and refuses anything that escapes it. */
function resolveKey(key) {
  const full = path.resolve(root, key);
  if (!full.startsWith(root + path.sep)) throw new Error(`Invalid storage key: ${key}`);
  return full;
}

const local = {
  name: "local",
  async put(tempPath, key) {
    const target = resolveKey(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.rename(tempPath, target);
    } catch (err) {
      if (err.code !== "EXDEV") throw err; // different disk: copy instead
      await fs.copyFile(tempPath, target);
      await fs.unlink(tempPath);
    }
  },
  localPath: resolveKey,
  async remove(key) {
    await fs.rm(resolveKey(key), { force: true });
  },
};

const drivers = { local };
const storage = drivers[env.STORAGE_DRIVER];

/** Creates the folders the local driver needs. Called once at startup. */
async function ensureStorageDirs() {
  await fs.mkdir(tmpDir, { recursive: true });
}

module.exports = { storage, tmpDir, ensureStorageDirs };
