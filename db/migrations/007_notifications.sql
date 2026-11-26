-- Phase 7: notifications. Every email goes through a queue (`notifications`) written in the
-- same transaction as the change that causes it, is rendered from an editable template in
-- the recipient's language, and is sent by a worker that retries failures and logs each try.

-- ---------------------------------------------------------------------------
-- Templates. The template keys, their variables and the default English text live in code
-- (src/modules/notifications/catalog.js); these tables only hold what staff changed.
-- ---------------------------------------------------------------------------
CREATE TABLE email_template_texts (
  template_key  VARCHAR(60)  NOT NULL,
  language_code VARCHAR(10)  NOT NULL REFERENCES languages(code) ON UPDATE CASCADE,
  subject       VARCHAR(200) NOT NULL,
  body          TEXT         NOT NULL CHECK (length(body) <= 20000),
  updated_by    UUID         REFERENCES users(id) ON DELETE SET NULL,
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (template_key, language_code)
);

-- Templates switched off (only the optional ones can be).
CREATE TABLE email_template_settings (
  template_key VARCHAR(60) PRIMARY KEY,
  enabled      BOOLEAN     NOT NULL,
  updated_by   UUID        REFERENCES users(id) ON DELETE SET NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One row: reminder timing and delivery settings.
CREATE TABLE notification_settings (
  id                      BOOLEAN      PRIMARY KEY DEFAULT TRUE CHECK (id),
  course_expiry_days      INT[]        NOT NULL DEFAULT '{14,3}',  -- reminders N days before course access ends
  certificate_expiry_days INT[]        NOT NULL DEFAULT '{30,7}',  -- reminders N days before a certificate expires
  retake_deadline_days    INT[]        NOT NULL DEFAULT '{3}',     -- reminders N days before the retake deadline
  renewal_url             VARCHAR(500),                            -- link in certificate reminders; NULL = the student app
  max_attempts            INT          NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  reminders_ran_at        TIMESTAMPTZ,                             -- last reminder check (shown to staff)
  updated_by             UUID         REFERENCES users(id) ON DELETE SET NULL,
  updated_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
INSERT INTO notification_settings DEFAULT VALUES;

-- ---------------------------------------------------------------------------
-- Course announcements (emailed to enrolled students and listed in the student app)
-- ---------------------------------------------------------------------------
CREATE TABLE announcements (
  id              UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id       UUID         NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title           VARCHAR(200) NOT NULL,
  body            TEXT         NOT NULL CHECK (length(body) <= 10000),
  audience        VARCHAR(20)  NOT NULL CHECK (audience IN ('active', 'all')),  -- all = expired access too
  recipient_count INT          NOT NULL DEFAULT 0,
  created_by      UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX announcements_course_idx ON announcements (course_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- The queue and delivery log
-- ---------------------------------------------------------------------------
CREATE TABLE notifications (
  id                  UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id             UUID         REFERENCES users(id) ON DELETE SET NULL,
  to_email            VARCHAR(320) NOT NULL,
  template_key        VARCHAR(60)  NOT NULL,
  category            VARCHAR(20)  NOT NULL,
  language_code       VARCHAR(10)  NOT NULL,
  subject             VARCHAR(300) NOT NULL,
  body                TEXT,                          -- NULL once a one-time link has been sent (see sensitive)
  sensitive           BOOLEAN      NOT NULL DEFAULT FALSE,  -- contains a sign-in/reset link: never shown, cleared after sending
  status              VARCHAR(20)  NOT NULL CHECK (status IN ('queued', 'sending', 'sent', 'failed', 'skipped', 'cancelled')),
  skip_reason         VARCHAR(40),
  attempts            INT          NOT NULL DEFAULT 0,
  max_attempts        INT          NOT NULL,
  next_attempt_at     TIMESTAMPTZ,
  locked_at           TIMESTAMPTZ,
  last_error          TEXT,
  sent_at             TIMESTAMPTZ,
  provider_message_id VARCHAR(300),
  dedupe_key          VARCHAR(200) UNIQUE,           -- reminders are queued at most once per key
  related_type        VARCHAR(40),                   -- enrolment, attempt, certificate, payment, announcement, user
  related_id          UUID,
  is_test             BOOLEAN      NOT NULL DEFAULT FALSE,
  created_by          UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX notifications_due_idx ON notifications (next_attempt_at) WHERE status = 'queued';
CREATE INDEX notifications_sending_idx ON notifications (locked_at) WHERE status = 'sending';
CREATE INDEX notifications_created_idx ON notifications (created_at DESC);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_related_idx ON notifications (related_type, related_id);
CREATE TRIGGER notifications_updated_at BEFORE UPDATE ON notifications
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Every send attempt, for the delivery log.
CREATE TABLE notification_deliveries (
  id              BIGSERIAL    PRIMARY KEY,
  notification_id UUID         NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  attempted_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  success         BOOLEAN      NOT NULL,
  error           TEXT,
  response        VARCHAR(500)
);
CREATE INDEX notification_deliveries_idx ON notification_deliveries (notification_id, attempted_at);

-- ---------------------------------------------------------------------------
-- Certificate renewal requests (the link in certificate expiry reminders)
-- ---------------------------------------------------------------------------
CREATE TABLE certificate_renewal_requests (
  id             UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  certificate_id UUID          NOT NULL REFERENCES certificates(id) ON DELETE CASCADE,
  user_id        UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  note           VARCHAR(1000),
  status         VARCHAR(20)   NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  outcome        VARCHAR(20)   CHECK (outcome IN ('renewed', 'dismissed')),
  requested_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  closed_at      TIMESTAMPTZ,
  closed_by      UUID          REFERENCES users(id) ON DELETE SET NULL,
  close_note     VARCHAR(500),
  CHECK ((status = 'open') = (closed_at IS NULL)),
  CHECK ((status = 'open') = (outcome IS NULL))
);
CREATE UNIQUE INDEX certificate_renewal_one_open ON certificate_renewal_requests (certificate_id) WHERE status = 'open';

-- New permission keys (the seed adds them too; admins have every permission).
INSERT INTO permissions (key, description) VALUES
  ('notifications.read', 'View the email log'),
  ('notifications.manage', 'Edit email templates and reminder settings, retry failed emails')
ON CONFLICT (key) DO NOTHING;
