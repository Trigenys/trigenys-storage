import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import type {DatabaseBinding} from "../src/worker.ts";
import {adoptGrant,observeGrant,transitionGrant} from "../src/backupGrantLifecycle.ts";
import {adoptExistingGrant,resolveCandidateGrant} from "../src/backupGrantResolver.ts";
const now=1800000000;
const scope={tenant:"alpha",repository:"daily"};
const initial={...scope,transportSha256:"a".repeat(64),maxBytes:1024,maxObjects:10,maxObjectBytes:512,maxRequestsPerMinute:20,maxRequestsPerDay:100,expiresAt:now+600};
const approval=(approvalId:string,at=now)=>({approvalId,now:at});
function setup(){
 const sqlite=new DatabaseSync(":memory:");
 sqlite.exec(readFileSync(new URL("../migrations/0007_backup_grant_lifecycle.sql",import.meta.url),"utf8"));
 const db:DatabaseBinding={prepare(sql){let args:unknown[]=[];const stmt={bind(...v:unknown[]){args=v;return stmt;},
 async first<T>(){return (sqlite.prepare(sql).get(...args as string[])??null) as T|null;},
 async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args as string[]).changes)}};}};return stmt;}};
 return {db,sqlite};
}
test("adoption preserves scope and verifier without exposing verifier in receipt",async()=>{
 const {db,sqlite}=setup();try{
 assert.equal(await observeGrant(db,scope,now),null);
 assert.deepEqual(await adoptGrant(db,initial,approval("adopt")),{version:1,state:"active"});
 const r=await observeGrant(db,scope,now);assert.equal(r?.maxBytes,1024);assert.equal(r?.mode,"append-only");assert.ok(!JSON.stringify(r).includes(initial.transportSha256));
 assert.equal((await observeGrant(db,scope,now+600))?.state,"expired");
 await assert.rejects(adoptGrant(db,initial,approval("duplicate")),/GRANT_CONFLICT/);
 await assert.rejects(adoptGrant(db,{...initial,tenant:"beta"},approval("duplicate-verifier")));
 assert.equal(await observeGrant(db,{tenant:"beta",repository:"daily"},now),null);
 }finally{sqlite.close();}
});
test("renewal is CAS, scopes isolated, audit atomic, no policy drift",async()=>{
 const {db,sqlite}=setup();try{
 await adoptGrant(db,initial,approval("adopt"));
 await adoptGrant(db,{...initial,tenant:"beta",transportSha256:"b".repeat(64)},approval("adopt-beta"));
 const outcomes=await Promise.allSettled([transitionGrant(db,scope,1,{kind:"renew",expiresAt:now+1000},approval("renew-a")),
 transitionGrant(db,scope,1,{kind:"renew",expiresAt:now+1200},approval("renew-b"))]);
 assert.equal(outcomes.filter(r=>r.status==="fulfilled").length,1);
 const r=await observeGrant(db,scope,now);assert.equal(r?.version,2);assert.equal(r?.maxObjects,10);
 assert.equal((await observeGrant(db,{tenant:"beta",repository:"daily"},now))?.version,1);
 await assert.rejects(transitionGrant(db,scope,2,{kind:"renew",expiresAt:now+2000},approval("adopt")));
 assert.equal((await observeGrant(db,scope,now))?.version,2);
 assert.equal(sqlite.prepare("SELECT count(*) AS n FROM backup_grant_audit WHERE tenant='alpha'").get()?.n,2);
 assert.throws(()=>sqlite.exec("UPDATE backup_grant SET max_bytes=10000,version=version+1 WHERE tenant='alpha'"));
 }finally{sqlite.close();}
});
test("revocation terminal, no delete or silent re-adoption",async()=>{
 const {db,sqlite}=setup();try{
 await adoptGrant(db,initial,approval("adopt"));
 assert.deepEqual(await transitionGrant(db,scope,1,{kind:"revoke"},approval("revoke")),{version:2,state:"revoked"});
 assert.equal((await observeGrant(db,scope,now))?.state,"revoked");
 await assert.rejects(transitionGrant(db,scope,2,{kind:"renew",expiresAt:now+900},approval("renew")),/GRANT_CONFLICT/);
 await assert.rejects(adoptGrant(db,initial,approval("readopt")),/GRANT_CONFLICT/);
 assert.throws(()=>sqlite.exec("DELETE FROM backup_grant"));
 }finally{sqlite.close();}
});
test("invalid scope, unbounded expiry, malformed approval rejected before write",async()=>{
 const {db,sqlite}=setup();try{
 for(const g of [{...initial,tenant:"backup-canary-a"},{...initial,repository:"../other"},{...initial,expiresAt:now+2592001},{...initial,maxObjects:0},{...initial,transportSha256:"raw-fixture"}])
 await assert.rejects(adoptGrant(db,g,approval("invalid")));
 await assert.rejects(adoptGrant(db,initial,approval("")));
 assert.equal(sqlite.prepare("SELECT count(*) AS n FROM backup_grant").get()?.n,0);
 }finally{sqlite.close();}
});

const legacyGrant={transportSecretSha256:initial.transportSha256,mode:"append-only",maxBytes:1024,maxObjects:10,maxObjectBytes:512,maxRequestsPerMinute:20,maxRequestsPerDay:100,expiresAt:now+600};
const rawInventory=(extra:Record<string,unknown>={})=>JSON.stringify({alpha:{backupRepositories:{daily:legacyGrant}},...extra});
test("candidate resolver preserves legacy until adoption, then never revives revoked or expired grant",async()=>{
 const {db,sqlite}=setup();try{
 const raw=rawInventory(),managed=new Set(["alpha/daily"]),unmanaged=new Set<string>();
 assert.equal((await resolveCandidateGrant(db,raw,unmanaged,scope,now))?.expiresAt,now+600);
 assert.equal(await resolveCandidateGrant(db,raw,managed,scope,now),null);
 await adoptExistingGrant(db,raw,scope,approval("adopt"));
 await transitionGrant(db,scope,1,{kind:"renew",expiresAt:now+1200},approval("renew"));
 assert.equal((await resolveCandidateGrant(db,raw,managed,scope,now+700))?.expiresAt,now+1200);
 assert.equal(await resolveCandidateGrant(db,raw,managed,scope,now+1200),null);
 await transitionGrant(db,scope,2,{kind:"revoke"},approval("revoke"));
 assert.equal(await resolveCandidateGrant(db,raw,unmanaged,scope,now+1),null);
 }finally{sqlite.close();}
});
test("candidate cutover refuses incomplete inventory, cross-legacy verifier and database outage",async()=>{
 const {db,sqlite}=setup();try{
 const raw=rawInventory(),unmanaged=new Set<string>();
 const duplicate=rawInventory({beta:{backupRepositories:{daily:legacyGrant}}});
 await assert.rejects(adoptExistingGrant(db,duplicate,scope,approval("duplicate")));
 await assert.rejects(adoptExistingGrant(db,raw,scope,approval("expired",now+600)),/GRANT_ADOPTION_NOT_ELIGIBLE/);
 await adoptExistingGrant(db,raw,scope,approval("adopt"));
 const drift=rawInventory({alpha:{backupRepositories:{}},beta:{backupRepositories:{daily:legacyGrant}}});
 assert.equal(await resolveCandidateGrant(db,drift,unmanaged,scope,now),null);
 assert.equal(await resolveCandidateGrant(db,drift,unmanaged,{tenant:"beta",repository:"daily"},now),null);
 assert.equal(await resolveCandidateGrant(db,"invalid",unmanaged,scope,now),null);
 const broken:DatabaseBinding={prepare(){throw Error("D1 unavailable");}};
 assert.equal(await resolveCandidateGrant(broken,raw,unmanaged,scope,now),null);
 }finally{sqlite.close();}
});


test("brownfield 0006 to 0007 preserves existing data and creates empty authority",()=>{
 const sqlite=new DatabaseSync(":memory:");try{
 const migrations=["0001_media_registry.sql","0002_media_variants.sql","0003_cloudinary_migration_queue.sql","0004_end_user_ownership.sql","0005_private_document.sql","0006_backup_repository.sql"];
 for(const name of migrations)sqlite.exec(readFileSync(new URL("../migrations/"+name,import.meta.url),"utf8"));
 sqlite.exec(`INSERT INTO media(id,tenant,folder,object_key,status,visibility,content_type,size_bytes,created_at,variants,owner_subject)
 VALUES('fixture-media','alpha','images','fixture-media-key','ready','private','image/webp',42,'2026-12-09','{}','fixture-owner');
 INSERT INTO media_migrations(id,tenant,folder,source_url,media_id,status,attempts) VALUES('fixture-import','alpha','images','https://example.invalid/synthetic','fixture-dest','processing',2);
 INSERT INTO private_document(app,organization_id,establishment_id,id,object_key,sha256,size_bytes,state,ready_at)
 VALUES('alpha','fixture-org','fixture-school','fixture-document','fixture-document-key','${"b".repeat(64)}',42,'ready','2026-12-09');
 INSERT INTO backup_object(tenant,repository,kind,name,object_key,sha256,size_bytes,state)
 VALUES('alpha','daily','data','fixture-data','fixture-data-key','${"c".repeat(64)}',42,'ready'),
 ('alpha','daily','snapshots','fixture-snapshot','fixture-snapshot-key','${"d".repeat(64)}',12,'ready'),
 ('beta','daily','data','fixture-pending','fixture-pending-key','${"e".repeat(64)}',10,'pending'),
 ('beta','daily','data','fixture-deleting','fixture-deleting-key','${"f".repeat(64)}',20,'deleting'),
 ('beta','daily','data','fixture-deleted','fixture-deleted-key','${"a".repeat(64)}',30,'deleted');
 INSERT INTO backup_request_budget VALUES('alpha','daily',29946743,20796,87,126),('beta','daily',29946743,20796,3,7);`);
 const tables=["media","media_migrations","private_document","backup_object","backup_request_budget"];
 const snapshot=()=>tables.map(table=>({table,rows:sqlite.prepare("SELECT * FROM "+table+" ORDER BY rowid").all()}));
 const schemaBefore=sqlite.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
 const before=snapshot();
 sqlite.exec(readFileSync(new URL("../migrations/0007_backup_grant_lifecycle.sql",import.meta.url),"utf8"));
 assert.deepEqual(snapshot(),before);
 const schemaAfter=sqlite.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all();
 assert.deepEqual(schemaAfter.filter(row=>schemaBefore.some(old=>old.name===row.name)),schemaBefore);
 assert.equal(sqlite.prepare("SELECT count(*) AS n FROM backup_grant").get()?.n,0);
 assert.equal(sqlite.prepare("SELECT count(*) AS n FROM backup_grant_audit").get()?.n,0);
 assert.equal(sqlite.prepare("PRAGMA integrity_check").get()?.integrity_check,"ok");
 }finally{sqlite.close();}
});
