-- Two more opt-in student emails: new courses published, and a weekly learning progress summary.
-- Off until the student turns them on (Settings > Preferences).
ALTER TABLE user_preferences
  ADD COLUMN email_new_courses       BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN email_learning_progress BOOLEAN NOT NULL DEFAULT FALSE;
