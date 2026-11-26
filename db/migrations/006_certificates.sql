-- Phase 6: certificates.
-- A template is reusable branding (wording, colours, logo, signature). Each course chooses
-- whether it awards a certificate, with which template, under which credential name and for
-- how long it stays valid. A certificate freezes everything printed on it when issued, so the
-- PDF and the public verification page never change if a name, course or template does later.

CREATE TABLE certificate_templates (
  id                  UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  name                VARCHAR(120)  NOT NULL UNIQUE,      -- for admins only
  heading             VARCHAR(120)  NOT NULL DEFAULT 'Certificate of Completion',
  -- Printed between the student's name and the credential, e.g. "has successfully completed".
  statement           VARCHAR(300)  NOT NULL DEFAULT 'has successfully completed the requirements of',
  footer_text         VARCHAR(500),
  signatory_name      VARCHAR(120),
  signatory_title     VARCHAR(120),
  logo_asset_id       UUID          REFERENCES media_assets(id) ON DELETE RESTRICT,
  signature_asset_id  UUID          REFERENCES media_assets(id) ON DELETE RESTRICT,
  accent_color        CHAR(7)       NOT NULL DEFAULT '#3F8F1F' CHECK (accent_color ~ '^#[0-9A-Fa-f]{6}$'),
  created_by          UUID          REFERENCES users(id) ON DELETE SET NULL,
  updated_by          UUID          REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- Per course ("certification programme"). No row, or enabled = false: no certificates.
CREATE TABLE course_certificate_settings (
  course_id        UUID          PRIMARY KEY REFERENCES courses(id) ON DELETE CASCADE,
  enabled          BOOLEAN       NOT NULL DEFAULT FALSE,
  template_id      UUID          REFERENCES certificate_templates(id) ON DELETE RESTRICT,
  -- The qualification printed on the certificate; the course title when empty.
  credential_name  VARCHAR(200),
  -- NULL = never expires. Renewal rules are still to be agreed with the client.
  validity_months  INT           CHECK (validity_months BETWEEN 1 AND 600),
  updated_by       UUID          REFERENCES users(id) ON DELETE SET NULL,
  updated_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK (NOT enabled OR template_id IS NOT NULL)
);

CREATE TABLE certificates (
  id               UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Public certificate ID printed on the PDF and used on the verification page.
  number           VARCHAR(20)   NOT NULL UNIQUE,
  user_id          UUID          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  course_id        UUID          NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  enrolment_id     UUID          NOT NULL REFERENCES enrolments(id) ON DELETE RESTRICT,
  template_id      UUID          REFERENCES certificate_templates(id) ON DELETE SET NULL,
  -- active -> revoked | superseded (replaced by a reissue). "Expired" is derived from expires_at.
  status           VARCHAR(20)   NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'superseded')),
  -- automatic: the platform issued it when the student became eligible.
  -- manual: staff issued it; override = true when the student was not eligible.
  issue_type       VARCHAR(20)   NOT NULL CHECK (issue_type IN ('automatic', 'manual', 'reissue')),
  override         BOOLEAN       NOT NULL DEFAULT FALSE,
  issue_reason     VARCHAR(500),
  issued_by        UUID          REFERENCES users(id) ON DELETE SET NULL,
  issued_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  -- First award date; a reissue keeps the original one.
  awarded_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  expires_at       TIMESTAMPTZ,
  -- Everything printed on the certificate, frozen at issue (names, titles, branding).
  content          JSONB         NOT NULL,
  -- Images printed on it; kept even if the template later changes, so the PDF stays the same.
  logo_asset_id      UUID        REFERENCES media_assets(id) ON DELETE RESTRICT,
  signature_asset_id UUID        REFERENCES media_assets(id) ON DELETE RESTRICT,
  replaces_id      UUID          REFERENCES certificates(id) ON DELETE RESTRICT,
  superseded_at    TIMESTAMPTZ,
  revoked_at       TIMESTAMPTZ,
  revoked_by       UUID          REFERENCES users(id) ON DELETE SET NULL,
  revoke_reason    VARCHAR(500),
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL)),
  CHECK ((status = 'superseded') = (superseded_at IS NOT NULL)),
  CHECK (issue_type = 'automatic' OR issue_reason IS NOT NULL),
  CHECK (issue_type <> 'reissue' OR replaces_id IS NOT NULL)
);
-- No duplicates: at most one current certificate per student and course.
CREATE UNIQUE INDEX certificates_one_active ON certificates (user_id, course_id) WHERE status = 'active';
CREATE INDEX certificates_issued_idx ON certificates (issued_at DESC);
CREATE INDEX certificates_course_idx ON certificates (course_id);
CREATE INDEX certificates_user_idx   ON certificates (user_id);
CREATE INDEX certificates_expiry_idx ON certificates (expires_at) WHERE status = 'active';

-- New permission keys (the seed adds them too; admins have every permission).
INSERT INTO permissions (key, description) VALUES
  ('certificates.read', 'View certificates and the certificate register'),
  ('certificates.templates', 'Manage certificate templates and course certificate settings')
ON CONFLICT (key) DO NOTHING;
