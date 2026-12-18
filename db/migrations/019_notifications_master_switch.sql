-- One switch for all optional student emails (Settings > Preferences > Notifications).
-- Off = none of the emails a student can choose are sent, whatever the single settings say;
-- on = each single setting decides. Account, payment, certificate-issued and support-reply
-- emails are always sent: they are not optional.
ALTER TABLE user_preferences
  ADD COLUMN email_notifications BOOLEAN NOT NULL DEFAULT TRUE;
