-- Isolated lifecycle authority; no existing grant is imported or enabled.
CREATE TABLE backup_grant (
 tenant TEXT NOT NULL, repository TEXT NOT NULL,
 transport_sha256 TEXT NOT NULL UNIQUE CHECK(length(transport_sha256)=64 AND transport_sha256 NOT GLOB '*[^0-9a-f]*'),
 max_bytes INTEGER NOT NULL CHECK(max_bytes BETWEEN 1 AND 53687091200),
 max_objects INTEGER NOT NULL CHECK(max_objects BETWEEN 1 AND 10000),
 max_object_bytes INTEGER NOT NULL CHECK(max_object_bytes BETWEEN 1 AND 33554432),
 max_requests_minute INTEGER NOT NULL CHECK(max_requests_minute BETWEEN 1 AND 240),
 max_requests_day INTEGER NOT NULL CHECK(max_requests_day BETWEEN 1 AND 10000),
 expires_at INTEGER NOT NULL CHECK(expires_at>0),
 state TEXT NOT NULL CHECK(state IN ('active','revoked')),
 version INTEGER NOT NULL CHECK(version>=1),
 changed_at INTEGER NOT NULL CHECK(changed_at>0),
 approval_id TEXT NOT NULL CHECK(length(approval_id) BETWEEN 1 AND 128),
 PRIMARY KEY(tenant,repository)
) STRICT;
CREATE TABLE backup_grant_audit (
 tenant TEXT NOT NULL, repository TEXT NOT NULL,
 version INTEGER NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL,
 changed_at INTEGER NOT NULL, approval_id TEXT NOT NULL,
 PRIMARY KEY(tenant,repository,version),
 UNIQUE(tenant,repository,approval_id)
) STRICT;
CREATE TRIGGER backup_grant_initial BEFORE INSERT ON backup_grant
WHEN NEW.version<>1 OR NEW.state<>'active' OR NEW.expires_at<=NEW.changed_at OR NEW.expires_at-NEW.changed_at>2592000
BEGIN SELECT RAISE(ABORT,'invalid initial grant'); END;
CREATE TRIGGER backup_grant_guard BEFORE UPDATE ON backup_grant
WHEN OLD.state='revoked' OR NEW.version<>OLD.version+1 OR NEW.changed_at<OLD.changed_at
 OR NEW.tenant<>OLD.tenant OR NEW.repository<>OLD.repository OR NEW.transport_sha256<>OLD.transport_sha256
 OR NEW.max_bytes<>OLD.max_bytes OR NEW.max_objects<>OLD.max_objects OR NEW.max_object_bytes<>OLD.max_object_bytes
 OR NEW.max_requests_minute<>OLD.max_requests_minute OR NEW.max_requests_day<>OLD.max_requests_day
 OR (NEW.state='active' AND (NEW.expires_at<=OLD.expires_at OR NEW.expires_at<=NEW.changed_at OR NEW.expires_at-NEW.changed_at>2592000))
 OR (NEW.state='revoked' AND NEW.expires_at<>OLD.expires_at)
BEGIN SELECT RAISE(ABORT,'invalid grant transition'); END;
CREATE TRIGGER backup_grant_no_delete BEFORE DELETE ON backup_grant
BEGIN SELECT RAISE(ABORT,'retain revoked grant tombstone'); END;
CREATE TRIGGER backup_grant_audit_insert AFTER INSERT ON backup_grant
BEGIN INSERT INTO backup_grant_audit VALUES(NEW.tenant,NEW.repository,NEW.version,NEW.state,NEW.expires_at,NEW.changed_at,NEW.approval_id); END;
CREATE TRIGGER backup_grant_audit_update AFTER UPDATE ON backup_grant
BEGIN INSERT INTO backup_grant_audit VALUES(NEW.tenant,NEW.repository,NEW.version,NEW.state,NEW.expires_at,NEW.changed_at,NEW.approval_id); END;
