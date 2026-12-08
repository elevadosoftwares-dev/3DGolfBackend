-- Translations of the apps' own text (menus, buttons, messages), edited by staff under
-- Languages > App text. The English text is the key; the list of keys ships with the
-- backend (src/modules/apptexts/student-keys.json). A key without a row shows in English.
CREATE TABLE app_text_translations (
  app           VARCHAR(30)  NOT NULL DEFAULT 'student',
  language_code VARCHAR(10)  NOT NULL REFERENCES languages(code) ON UPDATE CASCADE ON DELETE CASCADE,
  key           TEXT         NOT NULL,
  value         TEXT         NOT NULL CHECK (length(value) BETWEEN 1 AND 5000),
  updated_by    UUID         REFERENCES users(id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (app, language_code, key)
);
