INSERT INTO media(id,tenant,folder,object_key,status,visibility,content_type,size_bytes,created_at,variants,owner_subject)
 VALUES('fixture-media','alpha','images','fixture-media-key','ready','private','image/webp',42,'2026-12-09','{}','fixture-owner');
 INSERT INTO media_migrations(id,tenant,folder,source_url,media_id,status,attempts) VALUES('fixture-import','alpha','images','https://example.invalid/synthetic','fixture-dest','processing',2);
 INSERT INTO private_document(app,organization_id,establishment_id,id,object_key,sha256,size_bytes,state,ready_at)
 VALUES('alpha','fixture-org','fixture-school','fixture-document','fixture-document-key','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',42,'ready','2026-12-09');
 INSERT INTO backup_object(tenant,repository,kind,name,object_key,sha256,size_bytes,state)
 VALUES('alpha','daily','data','fixture-data','fixture-data-key','cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',42,'ready'),
 ('alpha','daily','snapshots','fixture-snapshot','fixture-snapshot-key','dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',12,'ready'),
 ('beta','daily','data','fixture-pending','fixture-pending-key','eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',10,'pending'),
 ('beta','daily','data','fixture-deleting','fixture-deleting-key','ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',20,'deleting'),
 ('beta','daily','data','fixture-deleted','fixture-deleted-key','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',30,'deleted');
 INSERT INTO backup_request_budget VALUES('alpha','daily',29946743,20796,87,126),('beta','daily',29946743,20796,3,7);
