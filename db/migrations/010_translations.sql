-- Translations for content that was English-only: assessments and their questions,
-- announcements, certificate templates and credential names.
--
-- Each table keeps its own columns as the default text (the language the staff member
-- wrote it in) and a `translations` object with the other languages, keyed by language
-- code. Students see their preferred language when a translation exists, otherwise the
-- default text.

-- {"ta": {"title": "...", "instructions": "..."}}
ALTER TABLE assessments ADD COLUMN translations JSONB NOT NULL DEFAULT '{}'::jsonb;

-- {"ta": {"prompt": "...", "explanation": "...", "options": ["label of option 1", "..."]}}
-- `options` follows the options' positions. True/false questions don't need it.
ALTER TABLE questions ADD COLUMN translations JSONB NOT NULL DEFAULT '{}'::jsonb;

-- {"ta": {"title": "...", "body": "..."}}
ALTER TABLE announcements ADD COLUMN translations JSONB NOT NULL DEFAULT '{}'::jsonb;

-- {"ta": {"heading": "...", "statement": "...", "footerText": "...", "signatoryTitle": "..."}}
ALTER TABLE certificate_templates ADD COLUMN translations JSONB NOT NULL DEFAULT '{}'::jsonb;

-- {"ta": "credential name in Tamil"}
ALTER TABLE course_certificate_settings ADD COLUMN credential_name_translations JSONB NOT NULL DEFAULT '{}'::jsonb;

-- The language an attempt's questions were frozen in (the student's language when it started).
ALTER TABLE assessment_attempts ADD COLUMN language_code VARCHAR(10);
