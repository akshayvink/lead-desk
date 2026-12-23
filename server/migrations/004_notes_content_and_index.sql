UPDATE notes SET content = body WHERE content IS NULL;
CREATE INDEX IF NOT EXISTS idx_notes_lead_id ON notes (lead_id);
