-- Custom staff roles: every role gets a display name (label) separate from its fixed key
-- (name). System roles (admin, instructor, student) can't be deleted; any role other
-- than student signs in to the admin panel.

ALTER TABLE roles ADD COLUMN label VARCHAR(60);
ALTER TABLE roles ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE roles SET label = INITCAP(REPLACE(name, '_', ' ')) WHERE label IS NULL;
ALTER TABLE roles ALTER COLUMN label SET NOT NULL;

CREATE UNIQUE INDEX roles_label_unique ON roles (LOWER(label));

-- The old instructor description promised course assignment, which doesn't exist.
UPDATE roles SET description = 'Teaches and grades; can do only what is switched on below'
WHERE name = 'instructor' AND description = 'Access limited to assigned courses and students';
