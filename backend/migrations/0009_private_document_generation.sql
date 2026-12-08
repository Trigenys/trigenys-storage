-- Immutable registry generation for newly created identities only.
-- No backfill of legacy rows; no removal or GC authorization.
CREATE TABLE private_document_generation (
 app TEXT NOT NULL, organization_id TEXT NOT NULL, establishment_id TEXT NOT NULL, document_id TEXT NOT NULL,
 generation TEXT NOT NULL UNIQUE CHECK(length(generation)=32 AND generation NOT GLOB '*[^0-9a-f]*'),
 object_key TEXT NOT NULL UNIQUE, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
 PRIMARY KEY(app,organization_id,establishment_id,document_id),
 FOREIGN KEY(app,organization_id,establishment_id,document_id)
   REFERENCES private_document(app,organization_id,establishment_id,id)
) STRICT;
CREATE TRIGGER private_document_generation_no_replace BEFORE INSERT ON private_document_generation
WHEN EXISTS(SELECT 1 FROM private_document_generation g WHERE
 (g.app=NEW.app AND g.organization_id=NEW.organization_id AND g.establishment_id=NEW.establishment_id AND g.document_id=NEW.document_id)
 OR g.generation=NEW.generation OR g.object_key=NEW.object_key)
BEGIN SELECT RAISE(ABORT,'retain original generation'); END;
CREATE TRIGGER private_document_generation_keep_update BEFORE UPDATE ON private_document_generation
BEGIN SELECT RAISE(ABORT,'immutable generation'); END;
CREATE TRIGGER private_document_generation_keep_delete BEFORE DELETE ON private_document_generation
BEGIN SELECT RAISE(ABORT,'retain generation'); END;
-- Existing INSERT OR IGNORE replay stays a no-op, including changed bytes
-- (the handler checks them after lookup). A registered missing row is an error.
CREATE TRIGGER private_document_generation_no_reinsert BEFORE INSERT ON private_document
WHEN EXISTS(SELECT 1 FROM private_document_generation g WHERE g.app=NEW.app
 AND g.organization_id=NEW.organization_id AND g.establishment_id=NEW.establishment_id AND g.document_id=NEW.id)
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_document d WHERE d.app=NEW.app
 AND d.organization_id=NEW.organization_id AND d.establishment_id=NEW.establishment_id AND d.id=NEW.id)
 THEN RAISE(ABORT,'registered document missing') ELSE RAISE(IGNORE) END;
END;
-- Reject an alternate scope attempting to replace a registered object key.
CREATE TRIGGER private_document_generation_key_guard BEFORE INSERT ON private_document
WHEN EXISTS(SELECT 1 FROM private_document_generation g WHERE g.object_key=NEW.object_key
 AND (g.app<>NEW.app OR g.organization_id<>NEW.organization_id OR g.establishment_id<>NEW.establishment_id OR g.document_id<>NEW.id))
BEGIN SELECT RAISE(ABORT,'registered object key conflict'); END;
CREATE TRIGGER private_document_generation_create AFTER INSERT ON private_document
BEGIN
 INSERT INTO private_document_generation VALUES(NEW.app,NEW.organization_id,NEW.establishment_id,NEW.id,
 lower(hex(randomblob(16))),NEW.object_key,NEW.sha256,NEW.size_bytes);
END;
CREATE TRIGGER private_document_generation_document_guard BEFORE UPDATE ON private_document
WHEN EXISTS(SELECT 1 FROM private_document_generation g WHERE g.app=OLD.app AND g.organization_id=OLD.organization_id
 AND g.establishment_id=OLD.establishment_id AND g.document_id=OLD.id)
 AND (NEW.app<>OLD.app OR NEW.organization_id<>OLD.organization_id OR NEW.establishment_id<>OLD.establishment_id
 OR NEW.id<>OLD.id OR NEW.object_key<>OLD.object_key OR NEW.sha256<>OLD.sha256 OR NEW.size_bytes<>OLD.size_bytes
 OR (OLD.state='revoked' AND NEW.state<>'revoked'))
BEGIN SELECT RAISE(ABORT,'immutable registered document'); END;
CREATE TRIGGER private_document_generation_document_keep BEFORE DELETE ON private_document
WHEN EXISTS(SELECT 1 FROM private_document_generation g WHERE g.app=OLD.app AND g.organization_id=OLD.organization_id
 AND g.establishment_id=OLD.establishment_id AND g.document_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'retain registered document'); END;
ALTER TABLE private_document_write_attempt ADD COLUMN generation TEXT;
CREATE TRIGGER private_document_attempt_generation_initial BEFORE INSERT ON private_document_write_attempt
WHEN NEW.generation IS NOT (SELECT g.generation FROM private_document_generation g WHERE g.app=NEW.app
 AND g.organization_id=NEW.organization_id AND g.establishment_id=NEW.establishment_id AND g.document_id=NEW.document_id)
BEGIN SELECT RAISE(ABORT,'write generation mismatch'); END;
CREATE TRIGGER private_document_attempt_generation_guard BEFORE UPDATE ON private_document_write_attempt
WHEN NEW.generation IS NOT OLD.generation
BEGIN SELECT RAISE(ABORT,'immutable attempt generation'); END;
