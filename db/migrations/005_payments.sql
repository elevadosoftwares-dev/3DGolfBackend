-- Phase 5 (manual): payments recorded by staff until an online payment provider is added.
-- A payment is never deleted or edited; a mistake is voided with a reason, so the money
-- trail stays complete. An online provider later adds rows with method 'online'.

CREATE TABLE payments (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID          NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  -- 'course': buying access to a course; 'retake_fee': one paid retake of an assessment.
  purpose           VARCHAR(20)   NOT NULL CHECK (purpose IN ('course', 'retake_fee')),
  course_id         UUID          NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  enrolment_id      UUID          REFERENCES enrolments(id) ON DELETE SET NULL,
  assessment_id     UUID          REFERENCES assessments(id) ON DELETE RESTRICT,
  amount_minor      BIGINT        NOT NULL CHECK (amount_minor >= 0),
  currency          CHAR(3)       NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method            VARCHAR(20)   NOT NULL
                    CHECK (method IN ('bank_transfer', 'cash', 'card', 'cheque', 'complimentary', 'other', 'online')),
  reference         VARCHAR(200),                       -- bank reference, receipt number…
  note              VARCHAR(500),
  paid_at           TIMESTAMPTZ   NOT NULL,             -- when the money was received
  recorded_by       UUID          REFERENCES users(id) ON DELETE SET NULL,
  -- A retake-fee payment unlocks exactly one retake; set when that attempt starts.
  used_attempt_id   UUID          REFERENCES assessment_attempts(id) ON DELETE SET NULL,
  used_at           TIMESTAMPTZ,
  voided_at         TIMESTAMPTZ,
  voided_by         UUID          REFERENCES users(id) ON DELETE SET NULL,
  void_reason       VARCHAR(500),
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CHECK ((purpose = 'retake_fee') = (assessment_id IS NOT NULL)),
  CHECK (purpose = 'retake_fee' OR used_attempt_id IS NULL),
  CHECK ((method = 'complimentary') = (amount_minor = 0)),
  CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE INDEX payments_paid_idx       ON payments (paid_at DESC);
CREATE INDEX payments_enrolment_idx  ON payments (enrolment_id) WHERE purpose = 'course';
CREATE INDEX payments_user_idx       ON payments (user_id);
-- Unused retake-fee credits, looked up on every eligibility check.
CREATE INDEX payments_retake_credit_idx ON payments (assessment_id, user_id)
  WHERE purpose = 'retake_fee' AND used_attempt_id IS NULL AND voided_at IS NULL;

-- Which payment paid for a retake attempt (retake_fee_status = 'paid').
ALTER TABLE assessment_attempts ADD COLUMN retake_payment_id UUID REFERENCES payments(id) ON DELETE SET NULL;
