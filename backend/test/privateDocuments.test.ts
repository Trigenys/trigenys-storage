import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import worker,{type Env} from "../src/worker.ts";
import { observePrivateProtection, recordPrivateProtection } from "../src/privateDocumentProtection.ts";

const org="00000000-0000-4000-8000-000000000001",other="00000000-0000-4000-8000-000000000002";
const school="00000000-0000-4000-8000-000000000011",doc="00000000-0000-4000-8000-000000000021";
const secret="fixture-document-secret-alpha-0123456789",beta="fixture-document-secret-beta-01234567890";
const pdf=()=>new TextEncoder().encode("%PDF-1.7\nsynthetic fixture, not a real document\n%%EOF\n");
async function sha(b:Uint8Array){return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",b as Uint8Array<ArrayBuffer>)),x=>x.toString(16).padStart(2,"0")).join("");}
function setup(legacy=false){
 const db=new DatabaseSync(":memory:");
 db.exec(readFileSync(new URL("../migrations/0005_private_document.sql",import.meta.url),"utf8"));
 db.exec(readFileSync(new URL("../migrations/0008_private_document_write_admission.sql",import.meta.url),"utf8"));
 if(legacy)db.prepare("INSERT INTO private_document(app,organization_id,establishment_id,id,object_key,sha256,size_bytes,state) VALUES(?,?,?,?,?,?,?,'pending')")
  .run("alpha",org,school,doc,"private-documents/v1/alpha/"+org+"/"+school+"/"+doc+".pdf",createHash("sha256").update(pdf()).digest("hex"),pdf().byteLength);
 db.exec(readFileSync(new URL("../migrations/0009_private_document_generation.sql",import.meta.url),"utf8"));
 db.exec(readFileSync(new URL("../migrations/0010_private_document_protection.sql",import.meta.url),"utf8"));
 const objects=new Map<string,ArrayBuffer>();let failOnce=false,puts=0;
 let beforePut:(()=>Promise<void>)|undefined;
 const env:Env={
  PRIVATE_DOCUMENTS_ENABLED:"true",
  PRIVATE_DOCUMENT_GC_ADMISSION_ENABLED:"true",
  PRIVATE_DOCUMENT_SCOPES_JSON:JSON.stringify({["alpha:"+org]:{secret,maxBytes:256},["alpha:"+other]:{secret:beta,maxBytes:256}}),
  DB:{prepare(sql){
   let args:string[]=[];
   const s={bind(...values:unknown[]){args=values as string[];return s;},
    async first<T>(){return (db.prepare(sql).get(...args)??null) as T|null;},
    async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};
   return s;
  }},
  MEDIA_BUCKET:{
   async put(key,bytes,options){
    assert.equal(options?.onlyIf?.etagDoesNotMatch,"*");
    if(beforePut)await beforePut();
    if(objects.has(key))return null;
    objects.set(key,bytes.slice(0));puts++;
    if(failOnce){failOnce=false;throw Error("lost acknowledgement");}
    return {};
   },
   async get(key){const b=objects.get(key);return b?{body:new Response(b).body!,size:b.byteLength}:null;},
   async delete(){throw Error("unexpected delete");}
  }
 };
 const path=(organization=org,id=doc,establishment=school,app="alpha")=>"https://storage.test/v1/private-documents/"+app+"/"+organization+"/"+establishment+"/"+id;
 const call=(url=path(),method="GET",headers:Record<string,string>={},body?:Uint8Array)=>worker.fetch(new Request(url,{method,headers:{"x-document-secret":secret,...headers},body:body as Uint8Array<ArrayBuffer>|undefined}),env);
 const put=async(b=pdf(),url=path(),headers:Record<string,string>={})=>call(url,"PUT",{"content-type":"application/pdf","x-content-sha256":await sha(b),...headers},b);
 return {db,env,objects,path,call,put,fail:()=>{failOnce=true;},puts:()=>puts, pause:(f:()=>Promise<void>)=>{beforePut=f;}, attempts:()=>db.prepare("SELECT state,count(*) AS n FROM private_document_write_attempt GROUP BY state ORDER BY state").all(),close:()=>db.close()};
}
test("private generated PDFs are opt-in, scoped, immutable and never publicly cached",async()=>{
 const s=setup();try{
  s.env.PRIVATE_DOCUMENTS_ENABLED="false";assert.equal((await s.put()).status,404);
  s.env.PRIVATE_DOCUMENTS_ENABLED="true";assert.equal((await s.put()).status,200);
  assert.equal((await s.put()).status,200);assert.equal(s.puts(),1);
  const result=await s.call();assert.equal(result.status,200);
  assert.equal(result.headers.get("cache-control"),"private, no-store");
  assert.equal(result.headers.get("access-control-allow-origin"),null);
  assert.equal(result.headers.get("content-disposition"),'attachment; filename="document.pdf"');
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()),pdf());
  assert.equal((await s.call(s.path(other))).status,404);
  assert.equal((await s.call(s.path(),"GET",{"x-document-secret":beta})).status,404);
  assert.equal((await s.call(s.path(org,doc,school,"beta"))).status,404);
  assert.equal((await s.call(s.path(),"GET",{"origin":"https://browser.test"})).status,403);
  assert.equal((await s.call(s.path()+"?token=x")).status,404);
  const changed=new TextEncoder().encode("%PDF-1.7\nchanged fixture\n%%EOF\n");
  assert.equal((await s.put(changed)).status,409);
  const revoked=await s.call(s.path()+"/revoke","POST");assert.equal(revoked.status,200);
  assert.equal((await s.call()).status,404);assert.equal((await s.put()).status,409);
  assert.equal((await s.call(s.path()+"/revoke","POST")).status,200);
  assert.equal(s.objects.size,1);
 }finally{s.close();}
});
test("retry after lost acknowledgement reconciles exact immutable object",async()=>{
 const s=setup();try{
  s.fail();assert.equal((await s.put()).status,503);
  const pending=await s.call(s.path()+"/status");
  assert.equal((await pending.json() as {state:string}).state,"pending");
  assert.equal((await s.call()).status,404);
  assert.equal((await s.put()).status,200);assert.equal(s.puts(),1);
  const result=await s.call();assert.equal(result.status,200);await result.arrayBuffer();
 }finally{s.close();}
});
test("invalid content, checksum, size and shared credentials fail closed",async()=>{
 const s=setup();try{
  assert.equal((await s.put(pdf(),s.path(),{"content-type":"image/webp"})).status,415);
  assert.equal((await s.put(new TextEncoder().encode("not pdf"))).status,415);
  assert.equal((await s.put(pdf(),s.path(),{"x-content-sha256":"a".repeat(64)})).status,422);
  assert.equal((await s.put(new Uint8Array(257))).status,413);
  assert.equal(s.objects.size,0);
  s.env.PRIVATE_DOCUMENT_SCOPES_JSON=JSON.stringify({["alpha:"+org]:{secret,maxBytes:256},["alpha:"+other]:{secret,maxBytes:256}});
  assert.equal((await s.put()).status,404);
 }finally{s.close();}
});
test("parallel retries converge, missing or tampered stored bytes fail closed",async()=>{
 const s=setup();try{
  const replies=await Promise.all([s.put(),s.put()]);
  assert.deepEqual(replies.map(x=>x.status),[200,200]);assert.equal(s.puts(),1);
  const k=[...s.objects.keys()][0];const b=s.objects.get(k)!;new Uint8Array(b)[10]^=1;
  assert.equal((await s.call()).status,503);
  s.objects.delete(k);assert.equal((await s.call()).status,503);
 }finally{s.close();}
});

test("write admitted before revoke remains observable until the actual R2 call returns",async()=>{
 const s=setup();try{
  let entered!:()=>void,release!:()=>void;
  const atPut=new Promise<void>(r=>{entered=r;});
  const barrier=new Promise<void>(r=>{release=r;});
  s.pause(async()=>{entered();await barrier;});
  const pending=s.put();
  try{
   await atPut;
   assert.deepEqual(s.attempts().map(x=>[x.state,x.n]),[["in_flight",1]]);
   assert.equal((await s.call(s.path()+"/revoke","POST")).status,200);
   assert.equal((await s.put()).status,409);
   assert.deepEqual(s.attempts().map(x=>[x.state,x.n]),[["in_flight",1]]);
   assert.equal(s.objects.size,0);
  }finally{release();}
  assert.equal((await pending).status,409);
  assert.deepEqual(s.attempts().map(x=>[x.state,x.n]),[["settled",1]]);
  assert.equal(s.objects.size,1);
  assert.equal((await s.call()).status,404);
 }finally{s.close();}
});
test("lost R2 acknowledgement keeps an unresolved write even after identical retry",async()=>{
 const s=setup();try{
  s.fail();
  assert.equal((await s.put()).status,503);
  assert.deepEqual(s.attempts().map(x=>[x.state,x.n]),[["in_flight",1]]);
  assert.equal((await s.put()).status,200);
  assert.equal(s.puts(),1);
  assert.deepEqual(s.attempts().map(x=>[x.state,x.n]),[["in_flight",1],["settled",1]]);
  assert.equal((await s.call(s.path()+"/revoke","POST")).status,200);
  assert.equal((await s.put()).status,409);
  assert.deepEqual(s.attempts().map(x=>[x.state,x.n]),[["in_flight",1],["settled",1]]);
 }finally{s.close();}
});
test("legacy V1 opt-out preserves existing contract without implying tracked writes",async()=>{
 const s=setup();try{
  delete s.env.PRIVATE_DOCUMENT_GC_ADMISSION_ENABLED;
  assert.equal((await s.put()).status,200);
  assert.equal((await s.call(s.path()+"/revoke","POST")).status,200);
  assert.deepEqual(s.attempts(),[]);
  assert.equal(s.objects.size,1);
 }finally{s.close();}
});

test("new generations are stable across retries and distinct across schools and organizations",async()=>{
 const s=setup();try{
  const sibling="00000000-0000-4000-8000-000000000012";
  assert.equal((await s.put()).status,200);
  const first=s.db.prepare("SELECT generation FROM private_document_generation WHERE organization_id=? AND establishment_id=?").get(org,school)?.generation;
  assert.match(String(first),/^[a-f0-9]{32}$/);
  assert.equal((await s.put()).status,200);
  assert.equal((await s.put(pdf(),s.path(org,doc,sibling))).status,200);
  assert.equal((await s.put(pdf(),s.path(other),{"x-document-secret":beta})).status,200);
  const rows=s.db.prepare("SELECT generation FROM private_document_generation").all();
  assert.equal(rows.length,3);assert.equal(new Set(rows.map(x=>x.generation)).size,3);
  assert.equal(s.db.prepare("SELECT generation FROM private_document_generation WHERE organization_id=? AND establishment_id=?").get(org,school)?.generation,first);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM private_document_write_attempt a JOIN private_document_generation g ON (a.app,a.organization_id,a.establishment_id,a.document_id,a.generation)=(g.app,g.organization_id,g.establishment_id,g.document_id,g.generation)").get()?.n,3);
 }finally{s.close();}
});
test("registered generation and revoked metadata survive attempted identity mutation",async()=>{
 const s=setup();try{
  assert.equal((await s.put()).status,200);
  assert.equal((await s.call(s.path()+"/revoke","POST")).status,200);
  const original=s.db.prepare("SELECT * FROM private_document_generation").get();
  assert.throws(()=>s.db.exec("UPDATE private_document_generation SET generation='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'"));
  assert.throws(()=>s.db.exec("DELETE FROM private_document_generation"));
  assert.throws(()=>s.db.exec("UPDATE private_document SET sha256='aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'"));
  assert.throws(()=>s.db.exec("UPDATE private_document SET state='pending',revoked_at=NULL"));
  assert.throws(()=>s.db.exec("DELETE FROM private_document"));
  assert.throws(()=>s.db.exec("UPDATE private_document_write_attempt SET generation=NULL"));
  s.db.exec("INSERT OR REPLACE INTO private_document SELECT app,organization_id,establishment_id,id,object_key,sha256,size_bytes,'pending',created_at,NULL,NULL FROM private_document");
  assert.equal(s.db.prepare("SELECT state FROM private_document").get()?.state,"revoked");
  assert.deepEqual(s.db.prepare("SELECT * FROM private_document_generation").get(),original);
  assert.equal((await s.put()).status,409);
 }finally{s.close();}
});
test("pre-migration legacy document is not backfilled or mistaken for generation-qualified",async()=>{
 const s=setup(true);try{
  assert.equal((await s.put()).status,200);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM private_document_generation").get()?.n,0);
  assert.equal(s.db.prepare("SELECT generation FROM private_document_write_attempt").get()?.generation,null);
  assert.equal((await s.call(s.path()+"/revoke","POST")).status,200);
  assert.equal((await s.put()).status,409);
 }finally{s.close();}
});

const protectionId=(n:number)=>"00000000-0000-4000-8000-"+String(n).padStart(12,"0");
const protectionScope=(s:ReturnType<typeof setup>)=>({app:"alpha",organizationId:org,establishmentId:school,documentId:doc,
 generation:String(s.db.prepare("SELECT generation FROM private_document_generation WHERE organization_id=? AND establishment_id=?").get(org,school)?.generation)});
test("independent holds survive revocation and release of only one hold",async()=>{
 const s=setup();try{
  assert.equal((await s.put()).status,200);
  const scope=protectionScope(s),db=s.env.DB;
  const before=await observePrivateProtection(db,scope);
  assert.deepEqual(before,{revision:0,activeHolds:0,retentionFloorMs:null,policyApproved:false,protectionState:"unknown",removalAuthorized:false});
  const first={requestId:protectionId(100),approvalRef:protectionId(200),expectedRevision:0,change:{action:"hold" as const,holdId:protectionId(300)}};
  assert.deepEqual(await recordPrivateProtection(db,scope,first),{revision:1,replay:false,removalAuthorized:false});
  assert.equal((await s.call(s.path()+"/revoke","POST")).status,200);
  await recordPrivateProtection(db,scope,{requestId:protectionId(101),approvalRef:protectionId(201),expectedRevision:1,change:{action:"hold",holdId:protectionId(301)}});
  assert.equal((await observePrivateProtection(db,scope))?.activeHolds,2);
  await recordPrivateProtection(db,scope,{requestId:protectionId(102),approvalRef:protectionId(202),expectedRevision:2,change:{action:"release_hold",holdId:protectionId(300)}});
  const one=await observePrivateProtection(db,scope);
  assert.equal(one?.activeHolds,1);assert.equal(one?.protectionState,"held");
  await recordPrivateProtection(db,scope,{requestId:protectionId(103),approvalRef:protectionId(203),expectedRevision:3,change:{action:"release_hold",holdId:protectionId(301)}});
  const last=await observePrivateProtection(db,scope);
  assert.equal(last?.activeHolds,0);assert.equal(last?.protectionState,"unknown");assert.equal(last?.removalAuthorized,false);
  assert.equal(s.objects.size,1);
 }finally{s.close();}
});
test("protection commands replay exact intent and reject stale or mismatched scope and hold",async()=>{
 const s=setup();try{
  assert.equal((await s.put()).status,200);
  const scope=protectionScope(s),db=s.env.DB;
  const d={requestId:protectionId(110),approvalRef:protectionId(210),expectedRevision:0,change:{action:"hold" as const,holdId:protectionId(310)}};
  await recordPrivateProtection(db,scope,d);
  assert.deepEqual(await recordPrivateProtection(db,scope,d),{revision:1,replay:true,removalAuthorized:false});
  await assert.rejects(recordPrivateProtection(db,scope,{...d,approvalRef:protectionId(211)}),/PROTECTION_CONFLICT/);
  await assert.rejects(recordPrivateProtection(db,scope,{...d,requestId:protectionId(111)}),/PROTECTION_CONFLICT/);
  for(const foreign of [{...scope,organizationId:other},{...scope,establishmentId:protectionId(12)},{...scope,generation:"0".repeat(32)}]){
   assert.equal(await observePrivateProtection(db,foreign),null);
   await assert.rejects(recordPrivateProtection(db,foreign,d),/PROTECTION_CONFLICT/);
  }
  await assert.rejects(recordPrivateProtection(db,scope,{...d,requestId:protectionId(112),expectedRevision:1,change:{action:"release_hold",holdId:protectionId(999)}}),/hold not active/);
  await assert.rejects(recordPrivateProtection(db,scope,{...d,requestId:protectionId(113),expectedRevision:1}),/hold identity already used/);
  assert.equal((await observePrivateProtection(db,scope))?.revision,1);
 }finally{s.close();}
});
test("retention floor can only increase and journal remains immutable",async()=>{
 const s=setup();try{
  assert.equal((await s.put()).status,200);
  const scope=protectionScope(s),db=s.env.DB;
  const d={requestId:protectionId(120),approvalRef:protectionId(220),expectedRevision:0,change:{action:"retain_until" as const,retentionUntilMs:1000}};
  await recordPrivateProtection(db,scope,d);
  await assert.rejects(recordPrivateProtection(db,scope,{...d,requestId:protectionId(121),expectedRevision:1,change:{action:"retain_until",retentionUntilMs:999}}),/retention floor must increase/);
  await recordPrivateProtection(db,scope,{...d,requestId:protectionId(122),expectedRevision:1,change:{action:"retain_until",retentionUntilMs:2000}});
  const v=await observePrivateProtection(db,scope);
  assert.equal(v?.retentionFloorMs,2000);assert.equal(v?.policyApproved,false);assert.equal(v?.removalAuthorized,false);
  assert.throws(()=>s.db.exec("UPDATE private_document_protection_event SET approval_ref='00000000-0000-4000-8000-000000000999'"),/append-only/);
  assert.throws(()=>s.db.exec("DELETE FROM private_document_protection_event"),/retain protection evidence/);
  assert.throws(()=>s.db.exec("INSERT OR REPLACE INTO private_document_protection_event SELECT * FROM private_document_protection_event LIMIT 1"),/retain original protection request/);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM private_document_protection_event").get()?.n,2);
 }finally{s.close();}
});
test("legacy document cannot acquire generation-scoped protection evidence by guessing generation",async()=>{
 const s=setup(true);try{
  assert.equal((await s.put()).status,200);
  const scope={app:"alpha",organizationId:org,establishmentId:school,documentId:doc,generation:"1".repeat(32)};
  assert.equal(await observePrivateProtection(s.env.DB,scope),null);
  await assert.rejects(recordPrivateProtection(s.env.DB,scope,{requestId:protectionId(130),approvalRef:protectionId(230),expectedRevision:0,change:{action:"hold",holdId:protectionId(330)}}),/PROTECTION_CONFLICT/);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM private_document_protection_event").get()?.n,0);
 }finally{s.close();}
});
