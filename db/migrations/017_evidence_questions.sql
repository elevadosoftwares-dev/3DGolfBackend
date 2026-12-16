-- Evidence questions: the student uploads photos or videos showing a task they completed
-- (and may add a short note). A person marks them, like written answers.

ALTER TABLE questions DROP CONSTRAINT questions_type_check;
ALTER TABLE questions ADD CONSTRAINT questions_type_check
  CHECK (type IN ('single', 'multiple', 'true_false', 'text', 'upload'));

-- Uploaded evidence is stored as media assets of their own purpose: never listed in the
-- media library, only reachable through the attempt.
ALTER TABLE media_assets DROP CONSTRAINT media_assets_purpose_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_purpose_check
  CHECK (purpose IN ('content', 'avatar', 'evidence'));

ALTER TABLE attempt_answers ADD COLUMN upload_asset_ids UUID[] NOT NULL DEFAULT '{}';

-- Uploaded files are part of the answer: they too are fixed once the attempt is submitted.
CREATE OR REPLACE FUNCTION protect_attempt_history() RETURNS trigger AS $$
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
    IF (NEW.selected_option_ids IS DISTINCT FROM OLD.selected_option_ids OR NEW.text_answer IS DISTINCT FROM OLD.text_answer
        OR NEW.upload_asset_ids IS DISTINCT FROM OLD.upload_asset_ids)
       AND (SELECT status FROM assessment_attempts WHERE id = OLD.attempt_id) <> 'in_progress' THEN
      RAISE EXCEPTION 'answers cannot be changed after the attempt was submitted';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
