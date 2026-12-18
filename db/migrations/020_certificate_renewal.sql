-- Certificate renewal, set per certified course ("certification level").
--
-- A course that awards an expiring certificate can offer renewal options. Each option is
-- "complete this course and pass its required assessments": the same course again (for
-- example watching the full Master Certification video), or the next-level course. When a
-- student completes the option they chose, their certificate is reissued automatically
-- with a new expiry date. Staff can still renew by hand (reissue), as before.

ALTER TABLE course_certificate_settings
  -- Renewal opens this many days before the certificate expires.
  ADD COLUMN renew_before_days INT NOT NULL DEFAULT 90 CHECK (renew_before_days BETWEEN 0 AND 3650),
  -- How long after expiry a student may still renew: NULL = any time, 0 = not after expiry.
  ADD COLUMN renew_grace_days INT CHECK (renew_grace_days BETWEEN 0 AND 3650),
  -- New expiry counted from: 'expiry' = the old expiry date (or the renewal day when the
  -- certificate has already expired), 'renewal' = the day the renewal is completed.
  ADD COLUMN renewal_expiry_from VARCHAR(10) NOT NULL DEFAULT 'expiry' CHECK (renewal_expiry_from IN ('expiry', 'renewal'));

CREATE TABLE certificate_renewal_options (
  id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The course whose certificate is renewed.
  course_id          UUID          NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  -- The course to complete (may be the same course).
  renewal_course_id  UUID          NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  -- Shown to students, e.g. "Watch the full Master Certification video". Empty = built from the course title.
  title              VARCHAR(200),
  -- true: certificate holders get access to the course for free when they start;
  -- false: they need access already (for example by buying the course).
  free_access        BOOLEAN       NOT NULL DEFAULT FALSE,
  position           INT           NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  UNIQUE (course_id, renewal_course_id)
);
CREATE INDEX certificate_renewal_options_course_idx ON certificate_renewal_options (course_id, position);

-- A student working on a renewal. Lessons and assessments count from `evidence_since`:
-- work done before it (for the certificate being renewed) does not count again.
CREATE TABLE certificate_renewals (
  id                 UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  certificate_id     UUID          NOT NULL REFERENCES certificates(id) ON DELETE CASCADE,
  user_id            UUID          NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option_id          UUID          REFERENCES certificate_renewal_options(id) ON DELETE SET NULL,
  renewal_course_id  UUID          NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  option_title       VARCHAR(200),
  status             VARCHAR(20)   NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed', 'cancelled')),
  evidence_since     TIMESTAMPTZ   NOT NULL,
  -- Lesson progress cleared when the student starts again on a course they had finished
  -- (kept for the record): [{ lessonId, completedAt }], and the old completion date.
  previous_progress  JSONB,
  started_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  completed_at       TIMESTAMPTZ,
  cancelled_at       TIMESTAMPTZ,
  new_certificate_id UUID          REFERENCES certificates(id) ON DELETE SET NULL,
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);
CREATE UNIQUE INDEX certificate_renewals_one_open ON certificate_renewals (certificate_id) WHERE status = 'in_progress';
CREATE INDEX certificate_renewals_user_course_idx ON certificate_renewals (user_id, renewal_course_id) WHERE status = 'in_progress';
