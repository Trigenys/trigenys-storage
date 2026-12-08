-- Protection evidence for immutable private-document registry generations.
-- Internal candidate journal only. No authenticated policy decision or removal grant.
CREATE TABLE private_document_protection_event (
 app TEXT NOT NULL, organization_id TEXT NOT NULL, establishment_id TEXT NOT NULL, document_id TEXT NOT NULL,
 generation TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 request_id TEXT NOT NULL UNIQUE CHECK(length(request_id)=36),
 action TEXT NOT NULL CHECK(action IN ('hold','release_hold','retain_until')),
 hold_id TEXT, retention_until_ms INTEGER,
 approval_ref TEXT NOT NULL CHECK(length(approval_ref)=36),
 PRIMARY KEY(app,organization_id,establishment_id,document_id,generation,revision),
 FOREIGN KEY(generation) REFERENCES private_document_generation(generation),
 CHECK((action IN ('hold','release_hold') AND hold_id IS NOT NULL AND length(hold_id)=36 AND retention_until_ms IS NULL)
 OR (action='retain_until' AND hold_id IS NULL AND retention_until_ms IS NOT NULL AND retention_until_ms BETWEEN 1 AND 9007199254740991))
) STRICT;
CREATE INDEX private_document_protection_hold ON private_document_protection_event(generation,hold_id,action);
CREATE TRIGGER private_document_protection_insert_guard BEFORE INSERT ON private_document_protection_event
BEGIN
 SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM private_document_generation g
  WHERE (g.app,g.organization_id,g.establishment_id,g.document_id,g.generation)=
  (NEW.app,NEW.organization_id,NEW.establishment_id,NEW.document_id,NEW.generation))
 THEN RAISE(ABORT,'protection generation mismatch') END;
 SELECT CASE WHEN EXISTS(SELECT 1 FROM private_document_protection_event WHERE request_id=NEW.request_id)
 THEN RAISE(ABORT,'retain original protection request') END;
 SELECT CASE WHEN NEW.revision<>coalesce((SELECT max(revision) FROM private_document_protection_event
   WHERE generation=NEW.generation),0)+1 THEN RAISE(ABORT,'protection revision conflict') END;
 SELECT CASE WHEN NEW.action='hold' AND EXISTS(SELECT 1 FROM private_document_protection_event
  WHERE generation=NEW.generation AND hold_id=NEW.hold_id AND action='hold')
 THEN RAISE(ABORT,'hold identity already used') END;
 SELECT CASE WHEN NEW.action='release_hold' AND
  (NOT EXISTS(SELECT 1 FROM private_document_protection_event WHERE generation=NEW.generation AND hold_id=NEW.hold_id AND action='hold')
   OR EXISTS(SELECT 1 FROM private_document_protection_event WHERE generation=NEW.generation AND hold_id=NEW.hold_id AND action='release_hold'))
 THEN RAISE(ABORT,'hold not active') END;
 SELECT CASE WHEN NEW.action='retain_until' AND NEW.retention_until_ms<=coalesce(
  (SELECT max(retention_until_ms) FROM private_document_protection_event WHERE generation=NEW.generation),0)
 THEN RAISE(ABORT,'retention floor must increase') END;
END;
CREATE TRIGGER private_document_protection_no_update BEFORE UPDATE ON private_document_protection_event
BEGIN SELECT RAISE(ABORT,'append-only protection evidence'); END;
CREATE TRIGGER private_document_protection_no_delete BEFORE DELETE ON private_document_protection_event
BEGIN SELECT RAISE(ABORT,'retain protection evidence'); END;
