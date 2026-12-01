-- Media library by language: every file belongs to a language (separate video per
-- language) or to Shared (language_code NULL: images, logos, files for every language),
-- and optionally to a folder inside that language.
--
-- The top level of the library is one virtual folder per language plus Shared, so a new
-- language gets its folder without any rows here. media_folders are the folders staff
-- create inside those; a folder's language is fixed (inherited from its parent).

CREATE TABLE media_folders (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id     UUID         REFERENCES media_folders(id) ON DELETE RESTRICT,
  language_code VARCHAR(10)  REFERENCES languages(code),   -- NULL = Shared
  name          VARCHAR(100) NOT NULL,
  created_by    UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- Folder names are unique (ignoring case) among their siblings.
CREATE UNIQUE INDEX media_folders_name_unique
  ON media_folders (COALESCE(parent_id::text, ''), COALESCE(language_code, ''), LOWER(name));
CREATE INDEX media_folders_parent_idx ON media_folders (parent_id);
CREATE TRIGGER media_folders_updated_at BEFORE UPDATE ON media_folders
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE media_assets ADD COLUMN language_code VARCHAR(10) REFERENCES languages(code);
ALTER TABLE media_assets ADD COLUMN folder_id UUID REFERENCES media_folders(id) ON DELETE RESTRICT;
CREATE INDEX media_assets_place_idx ON media_assets (purpose, language_code, folder_id, created_at DESC);

-- Existing videos, PDFs and captions used by lessons in exactly one language move to that
-- language (captions: the language of the subtitles). Everything else stays Shared.
UPDATE media_assets a
SET language_code = u.lang
FROM (
  SELECT asset_id, MIN(lang) AS lang
  FROM (
    SELECT video_id AS asset_id, language_code AS lang FROM lesson_translations WHERE video_id IS NOT NULL
    UNION ALL SELECT document_id, language_code FROM lesson_translations WHERE document_id IS NOT NULL
    UNION ALL SELECT asset_id, language_code FROM lesson_resources
    UNION ALL SELECT asset_id, caption_language_code FROM lesson_captions
  ) uses
  GROUP BY asset_id
  HAVING COUNT(DISTINCT lang) = 1
) u
WHERE a.id = u.asset_id
  AND a.purpose = 'content'
  AND a.kind IN ('video', 'document', 'caption')
  AND NOT EXISTS (SELECT 1 FROM courses c WHERE c.cover_image_id = a.id);
