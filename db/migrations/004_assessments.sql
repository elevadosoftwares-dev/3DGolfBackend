-- Phase 4: question banks, assessments, attempts, grading and retakes.
--
-- History is protected the same way as course content: when an attempt starts, the
-- questions it uses (text, options, correct answers, points) are copied into the attempt
-- (assessment_attempts.questions). Editing or deleting a question later never changes a
-- past result. Attempts are never deleted.

-- ---------------------------------------------------------------------------
-- Question banks
-- ---------------------------------------------------------------------------
CREATE TABLE question_banks (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  title       VARCHAR(200) NOT NULL,
  description VARCHAR(1000),
  course_id   UUID         REFERENCES courses(id) ON DELETE SET NULL,  -- optional grouping
  created_by  UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX question_banks_course_idx ON question_banks (course_id);
CREATE TRIGGER question_banks_updated_at BEFORE UPDATE ON question_banks
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- single:     one correct option (radio buttons)
-- multiple:   one or more correct options (checkboxes); all-or-nothing scoring
-- true_false: options "True" and "False"
-- text:       written answer, graded by a person
CREATE TABLE questions (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_id     UUID         NOT NULL REFERENCES question_banks(id) ON DELETE CASCADE,
  type        VARCHAR(20)  NOT NULL CHECK (type IN ('single', 'multiple', 'true_false', 'text')),
  prompt      TEXT         NOT NULL,                 -- Markdown
  explanation TEXT,                                  -- feedback shown after grading, if allowed
  points      INT          NOT NULL DEFAULT 1 CHECK (points BETWEEN 1 AND 100),
  position    INT          NOT NULL DEFAULT 0,
  created_by  UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX questions_bank_idx ON questions (bank_id, position);
CREATE TRIGGER questions_updated_at BEFORE UPDATE ON questions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE question_options (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id UUID         NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  label       VARCHAR(1000) NOT NULL,
  is_correct  BOOLEAN      NOT NULL DEFAULT FALSE,
  position    INT          NOT NULL
);
CREATE INDEX question_options_question_idx ON question_options (question_id, position);

-- ---------------------------------------------------------------------------
-- Assessments
-- ---------------------------------------------------------------------------
CREATE TABLE assessments (
  id                     UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  course_id              UUID         NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  module_id              UUID         REFERENCES course_modules(id) ON DELETE SET NULL, -- shown after this module; NULL = end of course
  title                  VARCHAR(200) NOT NULL,
  instructions           TEXT,                                  -- Markdown, shown before starting
  status                 VARCHAR(20)  NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  is_required            BOOLEAN      NOT NULL DEFAULT TRUE,    -- needed for the certificate (Phase 6)
  -- always: open any time; after_lessons: once the lessons of the module (or the whole course) are complete
  unlock_rule            VARCHAR(20)  NOT NULL DEFAULT 'always' CHECK (unlock_rule IN ('always', 'after_lessons')),
  passing_score          INT          NOT NULL DEFAULT 70 CHECK (passing_score BETWEEN 0 AND 100), -- percent
  time_limit_minutes     INT          CHECK (time_limit_minutes BETWEEN 1 AND 600),             -- NULL = untimed
  max_attempts           INT          CHECK (max_attempts BETWEEN 1 AND 100),                   -- NULL = unlimited; includes the first
  questions_per_attempt  INT          CHECK (questions_per_attempt >= 1),                       -- NULL = all; otherwise drawn at random
  shuffle_questions      BOOLEAN      NOT NULL DEFAULT FALSE,
  shuffle_options        BOOLEAN      NOT NULL DEFAULT FALSE,
  -- What students see after grading:
  --   score     score and pass/fail only (no answers)
  --   feedback  score, which questions were right or wrong, and explanations; never the correct options
  --   answers   everything, including the correct options
  --   none      only "submitted" until an admin releases the result (then as `score`)
  result_visibility      VARCHAR(20)  NOT NULL DEFAULT 'score' CHECK (result_visibility IN ('score', 'feedback', 'answers', 'none')),
  -- Retake rules (a retake is any attempt after the first; only after failing)
  retake_wait_hours      INT          CHECK (retake_wait_hours BETWEEN 1 AND 8760),             -- waiting period after a failed attempt
  retake_window_days     INT          CHECK (retake_window_days BETWEEN 1 AND 3650),            -- retakes must start within N days of the first fail
  retake_fee_minor       INT          CHECK (retake_fee_minor > 0),
  retake_fee_currency    CHAR(3),
  published_at           TIMESTAMPTZ,
  created_by             UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CHECK ((retake_fee_minor IS NULL) = (retake_fee_currency IS NULL))
);
CREATE INDEX assessments_course_idx ON assessments (course_id, status);
CREATE TRIGGER assessments_updated_at BEFORE UPDATE ON assessments
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The questions an assessment uses, in order. RESTRICT: a question in use can't be deleted.
CREATE TABLE assessment_questions (
  assessment_id UUID NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  question_id   UUID NOT NULL REFERENCES questions(id) ON DELETE RESTRICT,
  position      INT  NOT NULL,
  PRIMARY KEY (assessment_id, question_id)
);
CREATE INDEX assessment_questions_question_idx ON assessment_questions (question_id);

-- ---------------------------------------------------------------------------
-- Retake overrides: a one-off permission for a student's next attempt, granted by an
-- admin (permission retakes.override). Used up when that attempt starts.
-- ---------------------------------------------------------------------------
CREATE TABLE retake_grants (
  id            UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  assessment_id UUID         NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  user_id       UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  waive_wait    BOOLEAN      NOT NULL DEFAULT FALSE,   -- skip the waiting period
  waive_fee     BOOLEAN      NOT NULL DEFAULT FALSE,   -- no retake fee
  expires_at    TIMESTAMPTZ,                           -- must be used before this
  reason        VARCHAR(500) NOT NULL,
  granted_by    UUID         REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  used_at       TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);
CREATE INDEX retake_grants_lookup_idx ON retake_grants (assessment_id, user_id) WHERE used_at IS NULL AND revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Attempts
-- ---------------------------------------------------------------------------
CREATE TABLE assessment_attempts (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  assessment_id      UUID         NOT NULL REFERENCES assessments(id) ON DELETE RESTRICT,
  enrolment_id       UUID         NOT NULL REFERENCES enrolments(id) ON DELETE RESTRICT,
  user_id            UUID         NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  attempt_number     INT          NOT NULL CHECK (attempt_number >= 1),
  -- in_progress -> pending_review (has written answers) -> graded
  -- in_progress -> graded (all questions graded automatically)
  status             VARCHAR(20)  NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'pending_review', 'graded')),
  -- Frozen copy of the questions served, in display order, with correct answers and points.
  questions          JSONB        NOT NULL,
  -- Rules in force when the attempt started.
  passing_score      INT          NOT NULL,
  result_visibility  VARCHAR(20)  NOT NULL,
  started_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  deadline_at        TIMESTAMPTZ,                     -- started_at + time limit
  submitted_at       TIMESTAMPTZ,
  timed_out          BOOLEAN      NOT NULL DEFAULT FALSE,   -- submitted automatically at the deadline
  score_points       INT,
  max_points         INT          NOT NULL,
  score_percent      NUMERIC(5,2),
  passed             BOOLEAN,
  graded_at          TIMESTAMPTZ,
  graded_by          UUID         REFERENCES users(id) ON DELETE SET NULL,  -- NULL = graded automatically
  results_released_at TIMESTAMPTZ,                    -- for result_visibility 'none'
  is_retake          BOOLEAN      NOT NULL DEFAULT FALSE,
  -- not_required | waived | paid | unpaid  (payments arrive in Phase 5)
  retake_fee_status  VARCHAR(20)  NOT NULL DEFAULT 'not_required'
                     CHECK (retake_fee_status IN ('not_required', 'waived', 'paid', 'unpaid')),
  retake_grant_id    UUID         REFERENCES retake_grants(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  UNIQUE (assessment_id, user_id, attempt_number)
);
CREATE INDEX assessment_attempts_user_idx ON assessment_attempts (user_id, assessment_id);
CREATE INDEX assessment_attempts_status_idx ON assessment_attempts (status, assessment_id);
-- At most one open attempt per student and assessment.
CREATE UNIQUE INDEX assessment_attempts_one_open ON assessment_attempts (assessment_id, user_id) WHERE status = 'in_progress';

CREATE TABLE attempt_answers (
  attempt_id          UUID         NOT NULL REFERENCES assessment_attempts(id) ON DELETE RESTRICT,
  question_id         UUID         NOT NULL,          -- id inside attempt.questions
  selected_option_ids UUID[]       NOT NULL DEFAULT '{}',
  text_answer         TEXT,
  answered_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  is_correct          BOOLEAN,                        -- NULL until graded
  points_awarded      INT,
  grader_comment      VARCHAR(2000),
  graded_by           UUID         REFERENCES users(id) ON DELETE SET NULL,
  graded_at           TIMESTAMPTZ,
  PRIMARY KEY (attempt_id, question_id)
);

-- Attempts and answers are permanent records.
CREATE FUNCTION protect_attempt_history() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'assessment attempts and answers cannot be deleted';
  END IF;
  IF TG_TABLE_NAME = 'assessment_attempts' THEN
    IF NEW.questions IS DISTINCT FROM OLD.questions OR NEW.started_at IS DISTINCT FROM OLD.started_at
       OR NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.attempt_number IS DISTINCT FROM OLD.attempt_number THEN
      RAISE EXCEPTION 'the questions and identity of an attempt cannot be changed';
    END IF;
  ELSIF TG_TABLE_NAME = 'attempt_answers' THEN
    IF (NEW.selected_option_ids IS DISTINCT FROM OLD.selected_option_ids OR NEW.text_answer IS DISTINCT FROM OLD.text_answer)
       AND (SELECT status FROM assessment_attempts WHERE id = OLD.attempt_id) <> 'in_progress' THEN
      RAISE EXCEPTION 'answers cannot be changed after the attempt was submitted';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER assessment_attempts_protect BEFORE UPDATE OR DELETE ON assessment_attempts
  FOR EACH ROW EXECUTE FUNCTION protect_attempt_history();
CREATE TRIGGER attempt_answers_protect BEFORE UPDATE OR DELETE ON attempt_answers
  FOR EACH ROW EXECUTE FUNCTION protect_attempt_history();
