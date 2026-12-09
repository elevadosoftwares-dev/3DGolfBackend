-- Retake fees paid online. An order line is either a course or the fee for one retake of
-- an assessment (course_id is then the assessment's course). When the order is paid, a
-- retake-fee payment is recorded, which unlocks the student's next retake.

ALTER TABLE order_items
  ADD COLUMN purpose       VARCHAR(20) NOT NULL DEFAULT 'course' CHECK (purpose IN ('course', 'retake_fee')),
  ADD COLUMN assessment_id UUID REFERENCES assessments(id) ON DELETE RESTRICT,
  ADD CONSTRAINT order_items_retake_assessment_check CHECK ((purpose = 'retake_fee') = (assessment_id IS NOT NULL));

CREATE INDEX order_items_assessment_idx ON order_items (assessment_id) WHERE assessment_id IS NOT NULL;
