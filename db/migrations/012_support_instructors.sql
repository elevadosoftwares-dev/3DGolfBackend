-- Phase 8: support requests (tickets), data requests and support contact details.
-- Phase 9: instructors assigned to courses, and roles limited to their assigned courses.

-- ---- Support -----------------------------------------------------------------

-- How students reach the team, and who hears about new requests. One row.
CREATE TABLE support_settings (
  id                   BOOLEAN      PRIMARY KEY DEFAULT TRUE CHECK (id),
  contact_email        VARCHAR(320),
  contact_phone        VARCHAR(40),
  hours                VARCHAR(200),                -- e.g. "Mon–Fri, 9am–5pm UK time"
  response_time_hours  INT          NOT NULL DEFAULT 48 CHECK (response_time_hours BETWEEN 1 AND 720),
  notify_email         VARCHAR(320),                -- new requests are emailed here; NULL = nobody
  updated_by           UUID         REFERENCES users(id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
INSERT INTO support_settings DEFAULT VALUES;

CREATE SEQUENCE support_ticket_number_seq START 1001;

-- A help request from a student. Status: open (waiting for the team), answered (waiting for
-- the student), resolved (done; a new student message opens it again).
CREATE TABLE support_tickets (
  id                       UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  number                   VARCHAR(20)  NOT NULL UNIQUE DEFAULT ('SUP-' || nextval('support_ticket_number_seq')),
  user_id                  UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  category                 VARCHAR(30)  NOT NULL CHECK (category IN
                             ('course', 'assessment', 'certificate', 'payment', 'technical', 'account', 'data_request', 'other')),
  -- What a data request asks for (category data_request only).
  data_request             VARCHAR(20)  CHECK (data_request IN ('export', 'deletion', 'correction')),
  course_id                UUID         REFERENCES courses(id) ON DELETE SET NULL,
  subject                  VARCHAR(200) NOT NULL,
  status                   VARCHAR(20)  NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'resolved')),
  priority                 VARCHAR(10)  NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
  assigned_to              UUID         REFERENCES users(id) ON DELETE SET NULL,
  last_message_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_staff_reply_at      TIMESTAMPTZ,
  student_read_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),  -- replies after this are "new" for the student
  first_response_at        TIMESTAMPTZ,
  resolved_at              TIMESTAMPTZ,
  created_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CHECK ((category = 'data_request') = (data_request IS NOT NULL))
);
CREATE INDEX support_tickets_status_idx ON support_tickets (status, last_message_at DESC);
CREATE INDEX support_tickets_user_idx ON support_tickets (user_id, created_at DESC);
CREATE INDEX support_tickets_assigned_idx ON support_tickets (assigned_to) WHERE assigned_to IS NOT NULL;
CREATE TRIGGER support_tickets_updated_at BEFORE UPDATE ON support_tickets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- The conversation. Internal notes are staff-only and never shown to the student.
CREATE TABLE support_messages (
  id          UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id   UUID         NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
  author_id   UUID         REFERENCES users(id) ON DELETE SET NULL,
  from_staff  BOOLEAN      NOT NULL,
  internal    BOOLEAN      NOT NULL DEFAULT FALSE CHECK (NOT internal OR from_staff),
  body        TEXT         NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX support_messages_ticket_idx ON support_messages (ticket_id, created_at);

-- Accounts closed on request: personal details replaced, records kept (see users.anonymise).
ALTER TABLE users ADD COLUMN anonymised_at TIMESTAMPTZ;

-- ---- Instructors ---------------------------------------------------------------

-- 'assigned': people with this role only see the courses they are assigned to, and those
-- courses' students, enrolments, assessments, certificates and reports.
ALTER TABLE roles ADD COLUMN course_scope VARCHAR(20) NOT NULL DEFAULT 'all'
  CHECK (course_scope IN ('all', 'assigned'));
UPDATE roles SET course_scope = 'assigned' WHERE name = 'instructor';
UPDATE roles SET description = 'Teaches and grades their assigned courses; can do only what is switched on below'
WHERE name = 'instructor' AND description = 'Teaches and grades; can do only what is switched on below';

CREATE TABLE course_staff (
  course_id    UUID         NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  user_id      UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_by  UUID         REFERENCES users(id) ON DELETE SET NULL,
  assigned_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (course_id, user_id)
);
CREATE INDEX course_staff_user_idx ON course_staff (user_id);

-- Now that instructors only see their own courses, let them see those students and their
-- progress (switch off in Roles if not wanted).
INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, k FROM roles r, unnest(ARRAY['users.read', 'enrolments.read']) k WHERE r.name = 'instructor'
ON CONFLICT DO NOTHING;
