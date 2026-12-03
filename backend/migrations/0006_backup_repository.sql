-- Append-only Restic repository registry. Quota includes pending/deleting objects.
CREATE TABLE backup_object (
 tenant TEXT NOT NULL, repository TEXT NOT NULL, kind TEXT NOT NULL
 CHECK(kind IN ('config','data','keys','locks','snapshots','index')),
 name TEXT NOT NULL, object_key TEXT NOT NULL UNIQUE,
 sha256 TEXT NOT NULL CHECK(length(sha256)=64), size_bytes INTEGER NOT NULL CHECK(size_bytes>0),
 state TEXT NOT NULL CHECK(state IN ('pending','ready','deleting','deleted')),
 created_at TEXT NOT NULL DEFAULT (datetime('now')),
 PRIMARY KEY(tenant,repository,kind,name)
) STRICT;
CREATE INDEX backup_object_scope ON backup_object(tenant,repository,state,kind);
