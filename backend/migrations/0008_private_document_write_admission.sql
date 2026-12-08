-- Candidate GC write admission; additive, no physical removal authority.
-- A pending attempt is an unresolved obligation, never expires automatically.
CREATE TABLE private_document_write_attempt (
  app TEXT NOT NULL, organization_id TEXT NOT NULL, establishment_id TEXT NOT NULL, document_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL PRIMARY KEY,
  state TEXT NOT NULL CHECK(state IN ('in_flight','settled')),
  FOREIGN KEY(app,organization_id,establishment_id,document_id)
    REFERENCES private_document(app,organization_id,establishment_id,id)
) STRICT;
CREATE INDEX private_document_write_attempt_scope ON private_document_write_attempt
 (app,organization_id,establishment_id,document_id,state);
CREATE TRIGGER private_document_write_attempt_initial BEFORE INSERT ON private_document_write_attempt
WHEN NEW.state<>'in_flight' OR NOT EXISTS(
 SELECT 1 FROM private_document d WHERE d.app=NEW.app AND d.organization_id=NEW.organization_id
 AND d.establishment_id=NEW.establishment_id AND d.id=NEW.document_id AND d.state='pending')
BEGIN SELECT RAISE(ABORT,'write admission closed'); END;
CREATE TRIGGER private_document_write_attempt_guard BEFORE UPDATE ON private_document_write_attempt
WHEN OLD.state<>'in_flight' OR NEW.state<>'settled'
 OR NEW.app<>OLD.app OR NEW.organization_id<>OLD.organization_id
 OR NEW.establishment_id<>OLD.establishment_id OR NEW.document_id<>OLD.document_id OR NEW.attempt_id<>OLD.attempt_id
BEGIN SELECT RAISE(ABORT,'invalid write attempt transition'); END;
CREATE TRIGGER private_document_write_attempt_keep BEFORE DELETE ON private_document_write_attempt
BEGIN SELECT RAISE(ABORT,'retain write attempt history'); END;
