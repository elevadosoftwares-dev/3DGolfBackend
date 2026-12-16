-- Student profile: country (ISO 3166-1 alpha-2) and profession. Required for students:
-- the apps ask existing students for them on their next login (nullable here for that).
ALTER TABLE users
  ADD COLUMN country_code     CHAR(2),
  ADD COLUMN profession       VARCHAR(30)
    CHECK (profession IN ('golf_coach', 'fitness_coach', 'golf_learner', 'golf_enthusiast', 'biomedical_expert', 'other')),
  ADD COLUMN profession_other VARCHAR(100);

CREATE INDEX users_country_idx ON users (country_code) WHERE country_code IS NOT NULL;
CREATE INDEX users_profession_idx ON users (profession) WHERE profession IS NOT NULL;
