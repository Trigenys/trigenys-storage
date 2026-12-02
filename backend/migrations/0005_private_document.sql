-- Additive; existing media, Firebase and Cloudinary flows untouched.
CREATE TABLE private_document (
  app TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  establishment_id TEXT NOT NULL,
  id TEXT NOT NULL,
  object_key TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 8388608),
  state TEXT NOT NULL CHECK(state IN ('pending','ready','revoked')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  ready_at TEXT,
  revoked_at TEXT,
  PRIMARY KEY(app,organization_id,establishment_id,id),
  CHECK(state <> 'ready' OR ready_at IS NOT NULL),
  CHECK((state='revoked')=(revoked_at IS NOT NULL))
);
