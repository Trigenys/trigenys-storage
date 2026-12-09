-- Independent private image namespace; existing public/Firebase media untouched.
CREATE TABLE private_image_object (
 tenant TEXT NOT NULL,
 idempotency_key TEXT NOT NULL,
 media_id TEXT NOT NULL UNIQUE,
 object_key TEXT NOT NULL UNIQUE,
 content_type TEXT NOT NULL CHECK(content_type IN ('image/webp','image/png')),
 sha256 TEXT NOT NULL CHECK(length(sha256)=64),
 size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 8388608),
 state TEXT NOT NULL CHECK(state IN ('pending','ready')),
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
 PRIMARY KEY(tenant,idempotency_key)
) STRICT;
CREATE INDEX private_image_expiry ON private_image_object(expires_at,media_id);
-- Durable bounded reconciliation cursor; only the private image prefix is scanned.
CREATE TABLE private_image_sweep (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 cursor TEXT NOT NULL
) STRICT;
INSERT INTO private_image_sweep(singleton,cursor) VALUES(1,'');
