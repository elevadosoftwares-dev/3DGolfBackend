-- Phase 3: enrolments, course access and learning progress.
--
-- One enrolment per student and course. Granting access again reuses the row (and
-- keeps the progress), so repeated grants or payment notifications cannot create
-- duplicates. Status is derived:
--   revoked  revoked_at IS NOT NULL
--   expired  expires_at <= NOW()
--   active   otherwise
-- Students read published versions (course_versions); progress rows record the
-- version the lesson was last studied in. Lesson ids are the same in every version.

CREATE TABLE enrolments (
  id               UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id        UUID         NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  source           VARCHAR(20)  NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'purchase')),
  granted_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  granted_by       UUID         REFERENCES users(id) ON DELETE SET NULL,
  expires_at       TIMESTAMPTZ,                      -- NULL = no expiry
  revoked_at       TIMESTAMPTZ,
  revoked_by       UUID         REFERENCES users(id) ON DELETE SET NULL,
  revoke_reason    VARCHAR(500),
  note             VARCHAR(500),                     -- admin note, e.g. why access was granted
  completed_at     TIMESTAMPTZ,                      -- first time every lesson was completed
  last_lesson_id   UUID,                             -- resume point (no FK: lessons live in snapshots)
  last_accessed_at TIMESTAMPTZ,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, course_id)
);
CREATE INDEX enrolments_course_idx  ON enrolments (course_id);
CREATE INDEX enrolments_expires_idx ON enrolments (expires_at) WHERE revoked_at IS NULL;
CREATE INDEX enrolments_granted_idx ON enrolments (granted_at DESC);

CREATE TABLE lesson_progress (
  enrolment_id     UUID         NOT NULL REFERENCES enrolments(id) ON DELETE CASCADE,
  lesson_id        UUID         NOT NULL,            -- id inside the course snapshot
  version_id       UUID         NOT NULL REFERENCES course_versions(id) ON DELETE RESTRICT,
  position_seconds INT          NOT NULL DEFAULT 0 CHECK (position_seconds >= 0),
  duration_seconds INT          CHECK (duration_seconds IS NULL OR duration_seconds >= 0),
  completed_at     TIMESTAMPTZ,
  first_viewed_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_viewed_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (enrolment_id, lesson_id)
);
CREATE INDEX lesson_progress_version_idx ON lesson_progress (version_id);

CREATE TRIGGER enrolments_updated_at BEFORE UPDATE ON enrolments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
