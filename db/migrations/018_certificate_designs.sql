-- Certificate designs: a template may use the client's own design (a PNG/JPEG image or a
-- PDF from the media library) as the background. The system prints the student's name,
-- credential, date, certificate ID (and optionally a QR code) where design_layout says.
-- Without a design the built-in layout is used, as before.
ALTER TABLE certificate_templates
  ADD COLUMN design_asset_id UUID REFERENCES media_assets(id) ON DELETE RESTRICT,
  ADD COLUMN design_layout   JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Issued certificates keep the design they were printed with (the layout is frozen in content).
ALTER TABLE certificates
  ADD COLUMN design_asset_id UUID REFERENCES media_assets(id) ON DELETE RESTRICT;
