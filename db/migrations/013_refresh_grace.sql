-- Refresh token grace period.
-- A page that reloads (or a tab that closes) while its refresh request is in flight never
-- stores the new token, so the next page sends the old one. Within a short window after
-- rotation that old token is accepted once more instead of being treated as stolen.
ALTER TABLE user_sessions
  ADD COLUMN previous_refresh_token_hash CHAR(64),
  ADD COLUMN refresh_rotated_at          TIMESTAMPTZ;
