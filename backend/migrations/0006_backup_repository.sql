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

-- One row per registered repository, UTC minute/day fixed windows.
CREATE TABLE backup_request_budget (
 tenant TEXT NOT NULL, repository TEXT NOT NULL,
 minute INTEGER NOT NULL, day INTEGER NOT NULL,
 minute_requests INTEGER NOT NULL CHECK(minute_requests>0),
 day_requests INTEGER NOT NULL CHECK(day_requests>0),
 PRIMARY KEY(tenant,repository)
) STRICT;
