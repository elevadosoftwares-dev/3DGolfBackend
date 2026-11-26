-- Phase 1: foundation — users, roles/permissions, sessions, tokens,
-- preferences, consents, languages and audit logs.
-- Requires PostgreSQL 13+ (gen_random_uuid is built in).

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- Languages (used by preferences now, multilingual content later)
-- ---------------------------------------------------------------------------
CREATE TABLE languages (
  code        VARCHAR(10)  PRIMARY KEY,           -- e.g. 'en', 'es', 'ar'
  name        VARCHAR(100) NOT NULL,              -- English name
  native_name VARCHAR(100) NOT NULL,
  is_active   BOOLEAN      NOT NULL DEFAULT TRUE,
  is_default  BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- Only one default language can exist.
CREATE UNIQUE INDEX languages_one_default ON languages (is_default) WHERE is_default;

-- ---------------------------------------------------------------------------
-- Roles & permissions
-- ---------------------------------------------------------------------------
CREATE TABLE roles (
  id          SERIAL       PRIMARY KEY,
  name        VARCHAR(50)  NOT NULL UNIQUE,       -- 'admin', 'instructor', 'student'
  description TEXT,
  is_system   BOOLEAN      NOT NULL DEFAULT FALSE, -- system roles cannot be deleted
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

CREATE TABLE permissions (
  key         VARCHAR(100) PRIMARY KEY,           -- e.g. 'users.manage'
  description TEXT         NOT NULL
);

CREATE TABLE role_permissions (
  role_id        INT          NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_key VARCHAR(100) NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_key)
);

-- ---------------------------------------------------------------------------
-- Users (admins, instructors and students share one table)
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id                UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  role_id           INT          NOT NULL REFERENCES roles(id),
  email             VARCHAR(255) NOT NULL,
  password_hash     VARCHAR(255),                 -- NULL until an invitation is accepted
  first_name        VARCHAR(100) NOT NULL,
  last_name         VARCHAR(100) NOT NULL,
  phone             VARCHAR(30),
  avatar_url        TEXT,
  status            VARCHAR(20)  NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'active', 'inactive')),
  email_verified_at TIMESTAMPTZ,
  last_login_at     TIMESTAMPTZ,
  created_by        UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX users_email_unique ON users (LOWER(email));
CREATE INDEX users_role_idx   ON users (role_id);
CREATE INDEX users_status_idx ON users (status);
CREATE INDEX users_created_at_idx ON users (created_at DESC);
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- One-time tokens: email verification, password reset, invitations, email change.
-- Only a SHA-256 hash of each token is stored.
-- ---------------------------------------------------------------------------
CREATE TABLE user_tokens (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type        VARCHAR(30)  NOT NULL
              CHECK (type IN ('email_verification', 'password_reset', 'invitation', 'email_change')),
  token_hash  CHAR(64)     NOT NULL UNIQUE,
  new_email   VARCHAR(255),                       -- only for 'email_change'
  expires_at  TIMESTAMPTZ  NOT NULL,
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX user_tokens_user_type_idx ON user_tokens (user_id, type) WHERE used_at IS NULL;

-- ---------------------------------------------------------------------------
-- Login sessions (one row per device). The refresh token is "<session id>.<secret>";
-- only a hash of the secret is stored and it is rotated on every refresh.
-- ---------------------------------------------------------------------------
CREATE TABLE user_sessions (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash CHAR(64)     NOT NULL,
  user_agent         TEXT,
  ip_address         VARCHAR(45),
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_used_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  expires_at         TIMESTAMPTZ  NOT NULL,
  revoked_at         TIMESTAMPTZ,
  revoked_reason     VARCHAR(50)
);
CREATE INDEX user_sessions_active_idx ON user_sessions (user_id) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Preferences (user Settings checklist)
-- ---------------------------------------------------------------------------
CREATE TABLE user_preferences (
  user_id                     UUID        PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  language_code               VARCHAR(10) NOT NULL DEFAULT 'en' REFERENCES languages(code),
  timezone                    VARCHAR(64) NOT NULL DEFAULT 'UTC',
  captions_enabled            BOOLEAN     NOT NULL DEFAULT FALSE,
  email_course_updates        BOOLEAN     NOT NULL DEFAULT TRUE,
  email_assessment_reminders  BOOLEAN     NOT NULL DEFAULT TRUE,
  email_certification_notices BOOLEAN     NOT NULL DEFAULT TRUE,
  updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TRIGGER user_preferences_updated_at BEFORE UPDATE ON user_preferences
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- Consent history (append-only: the latest row per type is the current state)
-- ---------------------------------------------------------------------------
CREATE TABLE user_consents (
  id           BIGSERIAL    PRIMARY KEY,
  user_id      UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  consent_type VARCHAR(30)  NOT NULL CHECK (consent_type IN ('terms', 'privacy_policy', 'marketing')),
  version      VARCHAR(20),
  granted      BOOLEAN      NOT NULL,
  ip_address   VARCHAR(45),
  user_agent   TEXT,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX user_consents_user_type_idx ON user_consents (user_id, consent_type, created_at DESC);

-- ---------------------------------------------------------------------------
-- Audit log (append-only; updates and deletes are blocked by a trigger)
-- ---------------------------------------------------------------------------
CREATE TABLE audit_logs (
  id          BIGSERIAL    PRIMARY KEY,
  actor_id    UUID         REFERENCES users(id) ON DELETE SET NULL,
  actor_role  VARCHAR(50),
  action      VARCHAR(100) NOT NULL,             -- e.g. 'user.deactivated'
  entity_type VARCHAR(50)  NOT NULL,             -- e.g. 'user'
  entity_id   VARCHAR(100),
  before_data JSONB,
  after_data  JSONB,
  ip_address  VARCHAR(45),
  user_agent  TEXT,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX audit_logs_entity_idx  ON audit_logs (entity_type, entity_id);
CREATE INDEX audit_logs_actor_idx   ON audit_logs (actor_id);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);

CREATE OR REPLACE FUNCTION audit_logs_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION audit_logs_immutable();
