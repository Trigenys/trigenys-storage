import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import worker,{verifyToken,type Env} from "../src/worker.ts";
import {purgeExpiredImages,sweepPrivateImageOrphans} from "../src/signedImages.ts";

const origin="https://storage.example.test";
const chartsSecret="charts-test-only-abcdefghijklmnopqrstuvwxyz";
const otherSecret="other-test-only-abcdefghijklmnopqrstuvwxyz";
const signing="signing-test-only-abcdefghijklmnopqrstuvwxyz";
const png=()=>Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=","base64"));
const webp=()=>new Uint8Array([82,73,70,70,8,0,0,0,87,69,66,80,86,80,56,88]);
function setup(t:{maxBytes?:number;ttl?:number;urlTtl?:number}={}){
 const sqlite=new DatabaseSync(":memory:");
 const migrations=["0001_media_registry.sql","0002_media_variants.sql","0003_cloudinary_migration_queue.sql","0004_end_user_ownership.sql","0005_private_document.sql","0006_backup_repository.sql","0007_backup_grant_lifecycle.sql","0008_private_document_write_admission.sql","0009_private_document_generation.sql","0010_private_document_protection.sql"];
 for(const file of migrations)sqlite.exec(readFileSync(new URL("../migrations/"+file,import.meta.url),"utf8"));
 sqlite.exec("INSERT INTO media(id,tenant,folder,object_key,status,visibility,content_type,size_bytes,created_at) VALUES('legacy','xeption','products','legacy-key','ready','public','image/webp',16,'2026-01-01')");
 const historical=sqlite.prepare("SELECT * FROM media").all();
 sqlite.exec(readFileSync(new URL("../migrations/0011_private_image_object.sql",import.meta.url),"utf8"));
 assert.deepEqual(sqlite.prepare("SELECT * FROM media").all(),historical);
 const DB:Env["DB"]={prepare(sql){let args:unknown[]=[];const stmt={bind(...v:unknown[]){args=v;return stmt;},
 async first<T>(){return (sqlite.prepare(sql).get(...args as never[])??null) as T|null;},
 async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args as never[]).changes)}};}};return stmt;}};
 const objects=new Map<string,ArrayBuffer>();
 const writes={count:0,attempts:0,fail:false,failAfter:false};
 const deletes={count:0,fail:false};
 const env:Env={DB,MEDIA_BUCKET:{
 async put(key,body,options){
  writes.attempts++;
  if(writes.fail)throw Error("synthetic write failure");
  if(options?.onlyIf?.etagDoesNotMatch==="*"&&objects.has(key))return null;
  objects.set(key,body.slice(0));writes.count++;
  if(writes.failAfter)throw Error("synthetic lost receipt");
  return {};
 },
 async get(key){const v=objects.get(key);return v?{body:new Response(v).body!,size:v.byteLength}:null;},
 async delete(key){if(deletes.fail)throw Error("synthetic delete failure");objects.delete(key);deletes.count++;}
 },TOKEN_SIGNING_SECRET:signing,TENANT_CONFIG_JSON:JSON.stringify({
  charts:{secret:chartsSecret,allowedContentTypes:["image/png"],maxBytes:t.maxBytes??1024,objectTtlSeconds:t.ttl??691200,signedUrlTtlSeconds:t.urlTtl??604800},
  other:{secret:otherSecret,allowedContentTypes:["image/png"]},
  xeption:{secret:otherSecret},
 }),END_USER_TENANTS_JSON:JSON.stringify({firebase:{auth:{type:"firebase",projectId:"test-project"}}})};
 const path=(tenant:string,key:string)=>"/v1/tenants/"+tenant+"/objects/"+key;
 const upload=(key="report-1",body:Uint8Array=png(),tenant="charts",secret=chartsSecret,type="image/png")=>worker.fetch(new Request(origin+path(tenant,key),{method:"PUT",headers:{"x-tenant-secret":secret,"content-type":type},body:body.buffer as ArrayBuffer}),env);
 const issue=(key="report-1",ttl?:number,tenant="charts",secret=chartsSecret)=>worker.fetch(new Request(origin+path(tenant,key)+"/signed-url",{method:"POST",headers:{"x-tenant-secret":secret},...(ttl===undefined?{}:{body:JSON.stringify({ttlSeconds:ttl})})}),env);
 const get=(url:string)=>worker.fetch(new Request(origin+url),env);
 return {sqlite,env,objects,writes,deletes,upload,issue,get};
}
type Receipt={mediaId:string;key:string;createdAt:string;expiresAt:string;duplicate?:boolean};
type Signed={url:string;expiresAt:string};
async function body<T>(r:Response,status:number):Promise<T>{assert.equal(r.status,status);return await r.json() as T;}
async function error(r:Response,status:number,code:string){assert.deepEqual(await body(r,status),{error:code});}
test("PNG allowlist, signature and bounded size; legacy WebP default",async()=>{
 const s=setup({maxBytes:100});try{
 await error(await s.upload("bad",new Uint8Array(8)),415,"INVALID_PNG");
 await error(await s.upload("large",new Uint8Array(101)),413,"REQUEST_TOO_LARGE");
 await error(await s.upload("webp",webp(),"charts",chartsSecret,"image/webp"),415,"UNSUPPORTED_MEDIA_TYPE");
 await error(await s.upload("png",png(),"xeption",otherSecret),415,"UNSUPPORTED_MEDIA_TYPE");
 await body<Receipt>(await s.upload("webp",webp(),"xeption",otherSecret,"image/webp"),201);
 const r=await body<Receipt>(await s.upload(),201);
 assert.equal(r.key,"report-1");assert.equal(Date.parse(r.expiresAt)-Date.parse(r.createdAt),691200000);
 assert.equal(s.objects.size,2);
 }finally{s.sqlite.close();}
});
test("idempotent replay, collision and tenant scope; concurrent retries create one immutable generation",async()=>{
 const s=setup();try{
 const results=await Promise.all([s.upload(),s.upload()]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,201]);
 const rows=await Promise.all(results.map(r=>r.json() as Promise<Receipt>));
 assert.equal(rows[0].mediaId,rows[1].mediaId);
 const r=rows.find(x=>!x.duplicate)!;
 const attempts=s.writes.attempts;
 const duplicate=await body<Receipt>(await s.upload(),200);
 assert.deepEqual(duplicate,{...r,duplicate:true});
 assert.equal(s.writes.count,1);assert.equal(s.writes.attempts,attempts);
 const different=png();different[different.length-1]^=1;
 await error(await s.upload("report-1",different),409,"IDEMPOTENCY_CONFLICT");
 await error(await s.upload("report-1",png(),"other",chartsSecret),401,"UNAUTHORIZED");
 const other=await body<Receipt>(await s.upload("report-1",png(),"other",otherSecret),201);
 assert.notEqual(other.mediaId,r.mediaId);
 await error(await s.issue("report-1",10,"other",chartsSecret),401,"UNAUTHORIZED");
 await error(await s.upload("report-1",png(),"firebase",""),401,"UNAUTHORIZED");
 }finally{s.sqlite.close();}
});
test("pending recovery after ambiguous R2 result does not overwrite",async()=>{
 const s=setup();try{
 s.writes.failAfter=true;
 await error(await s.upload(),503,"STORAGE_UNAVAILABLE");
 await error(await s.issue(),404,"NOT_FOUND");
 s.writes.failAfter=false;
 await body<Receipt>(await s.upload(),201);
 assert.equal(s.writes.count,1);
 assert.equal(s.objects.size,1);
 await body<Receipt>(await s.upload(),200);
 }finally{s.sqlite.close();}
});
test("valid signed read, tamper, cross-tenant scope, expiry and reissuance",async()=>{
 const s=setup({urlTtl:120});try{
 const r=await body<Receipt>(await s.upload(),201);
 const short=await body<Signed>(await s.issue("report-1",10),200);
 const long=await body<Signed>(await s.issue("report-1",1000),200);
 assert.ok(Date.parse(long.expiresAt)>Date.parse(short.expiresAt));
 assert.ok(Date.parse(long.expiresAt)-Date.now()<=120000);
 const read=await s.get(long.url);
 assert.equal(read.status,200);assert.equal(read.headers.get("content-type"),"image/png");
 assert.equal(read.headers.get("cache-control"),"private, no-store");
 assert.equal(read.headers.get("x-content-type-options"),"nosniff");
 assert.deepEqual(new Uint8Array(await read.arrayBuffer()),png());
 await error(await s.get("/v1/media/charts/"+r.mediaId),404,"NOT_FOUND");
 await error(await s.get("/v1/media/charts/"+r.mediaId+"/w320"),404,"NOT_FOUND");
 const tampered=new URL(long.url,origin);
 const sig=tampered.searchParams.get("sig")!;
 tampered.searchParams.set("sig",(sig[0]==="A"?"B":"A")+sig.slice(1));
 await error(await s.get(tampered.pathname+tampered.search),403,"INVALID_SIGNATURE");
 await error(await s.get(long.url.replace("/charts/","/other/")),403,"INVALID_SIGNATURE");
 const saved=Date.now;
 try{Date.now=()=>Date.parse(short.expiresAt);await error(await s.get(short.url),403,"INVALID_SIGNATURE");
 const fresh=await body<Signed>(await s.issue("report-1",10),200);
 assert.ok(Date.parse(fresh.expiresAt)>Date.parse(short.expiresAt));assert.equal((await s.get(fresh.url)).status,200);
 }finally{Date.now=saved;}
 // An independently valid capability for a missing ID must not reveal other namespaces.
 s.objects.clear();await error(await s.get(long.url),404,"NOT_FOUND");
 }finally{s.sqlite.close();}
});
test("object expiry bounds URLs and purge retries safely, with fresh generation after purge",async()=>{
 const s=setup({ttl:90});try{
 const r=await body<Receipt>(await s.upload(),201);
 const u=await body<Signed>(await s.issue(),200);
 assert.equal(u.expiresAt,r.expiresAt);
 const at=Date.parse(r.expiresAt)/1000;
 // Simulate an object expiring independently of an otherwise valid URL.
 s.sqlite.prepare("UPDATE private_image_object SET expires_at=created_at+1").run();
 await error(await s.get(u.url),404,"NOT_FOUND");
 const saved=Date.now;
 try{Date.now=()=>at*1000;await error(await s.issue(),404,"NOT_FOUND");
 await error(await s.upload(),404,"NOT_FOUND");
 }finally{Date.now=saved;}
 s.deletes.fail=true;
 assert.deepEqual(await purgeExpiredImages(s.env,at),{deleted:0,failed:1});
 assert.equal(s.sqlite.prepare("SELECT count(*) n FROM private_image_object").get()?.n,1);
 s.deletes.fail=false;
 assert.deepEqual(await purgeExpiredImages(s.env,at),{deleted:1,failed:0});
 assert.deepEqual(await purgeExpiredImages(s.env,at),{deleted:0,failed:0});
 assert.equal(s.objects.size,0);
 assert.equal(s.sqlite.prepare("SELECT count(*) n FROM media").get()?.n,1);
 const next=await body<Receipt>(await s.upload(),201);
 assert.notEqual(next.mediaId,r.mediaId);
 await error(await s.get(u.url),404,"NOT_FOUND");
 }finally{s.sqlite.close();}
});
test("expired pending records receive cleanup grace, then converge",async()=>{
 const s=setup({ttl:60});try{
 s.writes.failAfter=true;await error(await s.upload(),503,"STORAGE_UNAVAILABLE");
 const row=s.sqlite.prepare("SELECT expires_at FROM private_image_object").get()!;
 const exp=Number(row.expires_at);
 assert.deepEqual(await purgeExpiredImages(s.env,exp),{deleted:0,failed:0});
 assert.deepEqual(await purgeExpiredImages(s.env,exp+3600),{deleted:1,failed:0});
 assert.equal(s.objects.size,0);
 }finally{s.sqlite.close();}
});
test("legacy Xeption remains WebP, 180-second token, immutable public route",async()=>{
 const s=setup();try{
 const req=(contentType:string)=>worker.fetch(new Request(origin+"/v1/uploads/authorize",{method:"POST",headers:{"x-tenant-secret":otherSecret},body:JSON.stringify({tenant:"xeption",folder:"products",contentType,maxBytes:1024})}),s.env);
 await error(await req("image/png"),415,"UNSUPPORTED_MEDIA_TYPE");
 const before=Math.floor(Date.now()/1000);
 const intent=await body<{token:string;uploadUrl:string;mediaUrl:string}>(await req("image/webp"),201);
 const claims=await verifyToken(intent.token,signing);
 assert.ok(claims && claims.exp>=before+180 && claims.exp<=Math.floor(Date.now()/1000)+180);
 const put=()=>worker.fetch(new Request(origin+intent.uploadUrl,{method:"PUT",headers:{authorization:"Bearer "+intent.token,"content-type":"image/webp"},body:webp().buffer as ArrayBuffer}),s.env);
 assert.equal((await put()).status,201);
 await error(await put(),409,"TOKEN_ALREADY_USED");
 const read=await s.get(intent.mediaUrl);assert.equal(read.status,200);
 assert.equal(read.headers.get("cache-control"),"public, max-age=31536000, immutable");
 assert.equal(read.headers.get("content-type"),"image/webp");
 }finally{s.sqlite.close();}
});
test("invalid TTL and malformed signed query fail closed",async()=>{
 const s=setup();try{
 await s.upload();
 await error(await s.issue("report-1",0),400,"INVALID_REQUEST");
 const u=await body<Signed>(await s.issue(),200);
 await error(await s.get(u.url+"&exp=1"),403,"INVALID_SIGNATURE");
 await error(await s.get(u.url.replace(/sig=[^&]+/,"sig=bad")),403,"INVALID_SIGNATURE");
 const noSecret=await worker.fetch(new Request(origin+"/v1/tenants/charts/objects/report-1/signed-url",{method:"POST"}),s.env);
 await error(noSecret,401,"UNAUTHORIZED");
 }finally{s.sqlite.close();}
});

test("bounded orphan reconciliation resumes its cursor and never deletes registered or foreign objects",async()=>{
 const s=setup();try{
 const r=await body<Receipt>(await s.upload(),201);
 const valid="private-images/v1/charts/"+r.mediaId;
 const orphan="private-images/v1/charts/00000000-0000-4000-8000-000000000001";
 const foreign="tenants/charts/products/old.webp";
 const young="private-images/v1/charts/00000000-0000-4000-8000-000000000002";
 for(const k of [orphan,foreign,young])s.objects.set(k,png().buffer as ArrayBuffer);
 const at=Math.floor(Date.now()/1000);
 // Deterministic two pages; include a foreign key as adversarial provider response.
 s.env.MEDIA_BUCKET.list=async(options)=>{
  assert.equal(options.prefix,"private-images/v1/");assert.equal(options.limit,100);
  if(!options.cursor)return {objects:[{key:orphan,uploaded:new Date((at-4000)*1000)},{key:valid,uploaded:new Date((at-4000)*1000)}],truncated:true,cursor:"next"};
  assert.equal(options.cursor,"next");
  return {objects:[{key:foreign,uploaded:new Date((at-4000)*1000)},{key:young,uploaded:new Date(at*1000)}],truncated:false};
 };
 assert.deepEqual(await sweepPrivateImageOrphans(s.env,at),{deleted:1,failed:0,scanned:2});
 assert.equal(s.sqlite.prepare("SELECT cursor FROM private_image_sweep").get()?.cursor,"next");
 assert.deepEqual(await sweepPrivateImageOrphans(s.env,at),{deleted:0,failed:0,scanned:2});
 assert.equal(s.sqlite.prepare("SELECT cursor FROM private_image_sweep").get()?.cursor,"");
 assert.equal(s.objects.has(orphan),false);
 for(const key of [valid,foreign,young])assert.equal(s.objects.has(key),true);
 }finally{s.sqlite.close();}
});
test("purge is bounded to 100 and resumes remaining expired records",async()=>{
 const s=setup();try{
 const add=s.sqlite.prepare("INSERT INTO private_image_object VALUES('charts',?,?,?,?,?,8,'ready',1,2)");
 for(let i=0;i<101;i++){
  const id="00000000-0000-4000-8000-"+String(i).padStart(12,"0");
  const key="private-images/v1/charts/"+id;
  add.run("key-"+i,id,key,"image/png","a".repeat(64));
  s.objects.set(key,png().buffer as ArrayBuffer);
 }
 assert.deepEqual(await purgeExpiredImages(s.env,3),{deleted:100,failed:0});
 assert.deepEqual(await purgeExpiredImages(s.env,3),{deleted:1,failed:0});
 assert.equal(s.objects.size,0);
 }finally{s.sqlite.close();}
});
test("per-tenant secrets: additive, independent, legacy map keeps priority",async()=>{
 const s=setup();try{
 const acme="acme-test-only-abcdefghijklmnopqrstuvwxyz";
 const e=s.env as Env&Record<string,string>;
 e.TENANTS_JSON=JSON.stringify({
  "acme-labs":{allowedContentTypes:["image/png"],maxBytes:1024},
  charts:{allowedContentTypes:["image/png"]},
  nosecret:{allowedContentTypes:["image/png"]},
  short:{allowedContentTypes:["image/png"]},
  leaky:{secret:"inline-secret-abcdefghijklmnopqrstuvwxyz"},
 });
 e.TENANT_SECRET_ACME_LABS=acme;
 e.TENANT_SECRET_CHARTS="intruder-test-only-abcdefghijklmnopqrstuvwxyz";
 e.TENANT_SECRET_SHORT="tiny";
 e.TENANT_SECRET_LEAKY="inline-secret-abcdefghijklmnopqrstuvwxyz";
 await body<Receipt>(await s.upload("r1",png(),"acme-labs",acme),201);
 assert.equal((await s.upload("r2",png(),"acme-labs",chartsSecret)).status,401);
 assert.equal((await s.upload("r3",png(),"acme-labs",otherSecret)).status,401);
 // legacy tenants untouched: the shadowing entry and its secret are ignored
 assert.equal((await s.upload("r4",png(),"charts","intruder-test-only-abcdefghijklmnopqrstuvwxyz")).status,401);
 await body<Receipt>(await s.upload("r4",png(),"charts",chartsSecret),201);
 await body<Receipt>(await s.upload("w1",webp(),"xeption",otherSecret,"image/webp"),201);
 // missing / short / inline-secret entries never become tenants
 for(const t of ["nosecret","short","leaky"])assert.equal((await s.upload("r5",png(),t,"inline-secret-abcdefghijklmnopqrstuvwxyz")).status,401,t);
 // tenant isolation: one tenant's secret cannot issue another tenant's URL
 assert.equal((await s.issue("r1",undefined,"acme-labs",chartsSecret)).status,401);
 await body<Signed>(await s.issue("r1",undefined,"acme-labs",acme),200);
 }finally{s.sqlite.close();}
});
