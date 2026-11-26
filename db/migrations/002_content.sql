-- Phase 2: courses, modules, lessons, media, multilingual content, published
-- course versions, prices, and CMS pages / FAQs.
--
-- Model
--   * Structure (course -> modules -> lessons, and their order) is shared by all languages.
--   * Text, videos, PDFs and captions live in per-language *_translations rows. These are
--     the editable DRAFT.
--   * Publishing a language freezes the draft into an immutable course_versions snapshot.
--     Students only ever read snapshots, so editing drafts never changes what students
--     see, and later phases (progress, assessment attempts) can point at the exact version.

-- ---------------------------------------------------------------------------
-- Media (videos, PDFs, captions, images). Files live in the storage driver;
-- rows are referenced with ON DELETE RESTRICT so files in use cannot be deleted.
-- ---------------------------------------------------------------------------
CREATE TABLE media_assets (
  id             UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  kind           VARCHAR(20)  NOT NULL CHECK (kind IN ('video', 'document', 'caption', 'image')),
  original_name  VARCHAR(255) NOT NULL,
  mime_type      VARCHAR(100) NOT NULL,
  size_bytes     BIGINT       NOT NULL CHECK (size_bytes >= 0),
  storage_driver VARCHAR(20)  NOT NULL,
  storage_key    VARCHAR(500) NOT NULL,
  title          VARCHAR(200),                    -- optional friendly name for the library
  -- 'avatar' files are profile photos; they are kept out of the course media library.
  purpose        VARCHAR(20)  NOT NULL DEFAULT 'content' CHECK (purpose IN ('content', 'avatar')),
  uploaded_by    UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (storage_driver, storage_key)
);
CREATE INDEX media_assets_kind_idx ON media_assets (purpose, kind, created_at DESC);

-- Profile photos are stored as media; the API sends a fresh signed link each time,
-- so a URL column no longer makes sense.
ALTER TABLE users DROP COLUMN avatar_url;
ALTER TABLE users ADD COLUMN avatar_asset_id UUID REFERENCES media_assets(id) ON DELETE SET NULL;

-- ---------------------------------------------------------------------------
-- Courses
-- ---------------------------------------------------------------------------
CREATE TABLE courses (
  id                    UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  slug                  VARCHAR(120) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  -- draft: never published (or every language unpublished); published: at least one
  -- language is live; archived: hidden from new students.
  status                VARCHAR(20)  NOT NULL DEFAULT 'draft'
                        CHECK (status IN ('draft', 'published', 'archived')),
  -- Language whose published content is used when a translation is missing.
  fallback_language_code VARCHAR(10) NOT NULL REFERENCES languages(code),
  -- How long an enrolment gives access. NULL = no expiry.
  access_duration_days  INT          CHECK (access_duration_days BETWEEN 1 AND 3650),
  cover_image_id        UUID         REFERENCES media_assets(id) ON DELETE RESTRICT,
  first_published_at    TIMESTAMPTZ,
  -- Bumped on every draft content change; compared with live versions to show
  -- "unpublished changes" in the admin panel.
  content_updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  archived_at           TIMESTAMPTZ,
  created_by            UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX courses_status_idx ON courses (status, created_at DESC);
CREATE TRIGGER courses_updated_at BEFORE UPDATE ON courses
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE course_translations (
  course_id     UUID         NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  language_code VARCHAR(10)  NOT NULL REFERENCES languages(code),
  title         VARCHAR(200) NOT NULL,
  summary       VARCHAR(500),
  description   TEXT,                             -- Markdown
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (course_id, language_code)
);
CREATE TRIGGER course_translations_updated_at BEFORE UPDATE ON course_translations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Price per currency (amount in minor units, e.g. pence). Payments come in Phase 5.
CREATE TABLE course_prices (
  course_id    UUID    NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  currency     CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor BIGINT  NOT NULL CHECK (amount_minor >= 0),
  PRIMARY KEY (course_id, currency)
);

-- ---------------------------------------------------------------------------
-- Modules and lessons (shared structure)
-- ---------------------------------------------------------------------------
CREATE TABLE course_modules (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id  UUID        NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  position   INT         NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX course_modules_course_idx ON course_modules (course_id, position);
CREATE TRIGGER course_modules_updated_at BEFORE UPDATE ON course_modules
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE module_translations (
  module_id     UUID         NOT NULL REFERENCES course_modules(id) ON DELETE CASCADE,
  language_code VARCHAR(10)  NOT NULL REFERENCES languages(code),
  title         VARCHAR(200) NOT NULL,
  description   TEXT,
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (module_id, language_code)
);
CREATE TRIGGER module_translations_updated_at BEFORE UPDATE ON module_translations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE lessons (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  module_id         UUID        NOT NULL REFERENCES course_modules(id) ON DELETE CASCADE,
  type              VARCHAR(20) NOT NULL CHECK (type IN ('video', 'document', 'text')),
  position          INT         NOT NULL,
  estimated_minutes INT         CHECK (estimated_minutes BETWEEN 1 AND 1440),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX lessons_module_idx ON lessons (module_id, position);
CREATE TRIGGER lessons_updated_at BEFORE UPDATE ON lessons
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE lesson_translations (
  lesson_id      UUID         NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  language_code  VARCHAR(10)  NOT NULL REFERENCES languages(code),
  title          VARCHAR(200) NOT NULL,
  summary        VARCHAR(500),
  body           TEXT,                            -- Markdown (main content of 'text' lessons)
  video_id       UUID         REFERENCES media_assets(id) ON DELETE RESTRICT,
  document_id    UUID         REFERENCES media_assets(id) ON DELETE RESTRICT,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (lesson_id, language_code)
);
CREATE TRIGGER lesson_translations_updated_at BEFORE UPDATE ON lesson_translations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Extra files on a lesson (worksheets, PDFs). Only `downloadable` ones get download links.
CREATE TABLE lesson_resources (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  lesson_id     UUID         NOT NULL,
  language_code VARCHAR(10)  NOT NULL,
  asset_id      UUID         NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  title         VARCHAR(200) NOT NULL,
  downloadable  BOOLEAN      NOT NULL DEFAULT TRUE,
  position      INT          NOT NULL,
  FOREIGN KEY (lesson_id, language_code)
    REFERENCES lesson_translations(lesson_id, language_code) ON DELETE CASCADE
);
CREATE INDEX lesson_resources_lesson_idx ON lesson_resources (lesson_id, language_code, position);

-- Caption tracks (.vtt) for a lesson video. `caption_language_code` is the language of
-- the subtitles, which may differ from the lesson language (e.g. English video, Spanish captions).
CREATE TABLE lesson_captions (
  lesson_id             UUID        NOT NULL,
  language_code         VARCHAR(10) NOT NULL,
  caption_language_code VARCHAR(10) NOT NULL REFERENCES languages(code),
  asset_id              UUID        NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  PRIMARY KEY (lesson_id, language_code, caption_language_code),
  FOREIGN KEY (lesson_id, language_code)
    REFERENCES lesson_translations(lesson_id, language_code) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------
-- Published versions (immutable snapshots, one series per course and language)
-- ---------------------------------------------------------------------------
CREATE TABLE course_versions (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id      UUID        NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  language_code  VARCHAR(10) NOT NULL REFERENCES languages(code),
  version_number INT         NOT NULL,
  snapshot       JSONB       NOT NULL,
  change_note    VARCHAR(500),
  published_by   UUID        REFERENCES users(id) ON DELETE SET NULL,
  published_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (course_id, language_code, version_number)
);

CREATE OR REPLACE FUNCTION course_versions_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'course_versions is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER course_versions_no_update BEFORE UPDATE OR DELETE ON course_versions
  FOR EACH ROW EXECUTE FUNCTION course_versions_immutable();

-- Files a version uses, so they can never be deleted while a version needs them.
CREATE TABLE course_version_assets (
  version_id UUID NOT NULL REFERENCES course_versions(id) ON DELETE RESTRICT,
  asset_id   UUID NOT NULL REFERENCES media_assets(id) ON DELETE RESTRICT,
  PRIMARY KEY (version_id, asset_id)
);
CREATE INDEX course_version_assets_asset_idx ON course_version_assets (asset_id);

-- Which version is live for each language. No row = that language is not published.
CREATE TABLE course_live_versions (
  course_id     UUID        NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  language_code VARCHAR(10) NOT NULL REFERENCES languages(code),
  version_id    UUID        NOT NULL REFERENCES course_versions(id) ON DELETE RESTRICT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (course_id, language_code)
);

-- ---------------------------------------------------------------------------
-- CMS pages (FAQ intro, privacy policy, terms, refund policy, custom pages).
-- Each translation keeps a draft and the published copy side by side.
-- ---------------------------------------------------------------------------
CREATE TABLE cms_pages (
  id         UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  slug       VARCHAR(120) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  is_system  BOOLEAN      NOT NULL DEFAULT FALSE,  -- legal pages cannot be deleted
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE TRIGGER cms_pages_updated_at BEFORE UPDATE ON cms_pages
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE cms_page_translations (
  page_id          UUID         NOT NULL REFERENCES cms_pages(id) ON DELETE CASCADE,
  language_code    VARCHAR(10)  NOT NULL REFERENCES languages(code),
  draft_title      VARCHAR(200) NOT NULL,
  draft_body       TEXT         NOT NULL DEFAULT '',
  published_title  VARCHAR(200),
  published_body   TEXT,
  published_at     TIMESTAMPTZ,
  published_by     UUID         REFERENCES users(id) ON DELETE SET NULL,
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (page_id, language_code)
);
CREATE TRIGGER cms_page_translations_updated_at BEFORE UPDATE ON cms_page_translations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE faq_items (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  category     VARCHAR(100),
  position     INT         NOT NULL,
  is_published BOOLEAN     NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TRIGGER faq_items_updated_at BEFORE UPDATE ON faq_items
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE faq_item_translations (
  faq_id        UUID         NOT NULL REFERENCES faq_items(id) ON DELETE CASCADE,
  language_code VARCHAR(10)  NOT NULL REFERENCES languages(code),
  question      VARCHAR(500) NOT NULL,
  answer        TEXT         NOT NULL,           -- Markdown
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (faq_id, language_code)
);
CREATE TRIGGER faq_item_translations_updated_at BEFORE UPDATE ON faq_item_translations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The legal/policy pages the student portal links to.
INSERT INTO cms_pages (slug, is_system) VALUES
  ('privacy-policy', TRUE), ('terms', TRUE), ('refund-policy', TRUE);
