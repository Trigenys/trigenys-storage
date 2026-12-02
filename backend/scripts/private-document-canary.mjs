// Smoke test for dedicated staging, isolated local Worker or explicitly approved production synthetic scope.
// Node 24. Requires two distinct registered synthetic org credentials.
// Never provisions credentials or deletes objects; production mode requires a dedicated synthetic namespace.
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
const origin=process.env.STORAGE_CANARY_ORIGIN??"";
const u=new URL(origin);
const mode=process.env.STORAGE_CANARY_MODE??"staging";
assert.ok(["staging","local-runtime","production-synthetic"].includes(mode),"unsupported canary mode");
const local=mode==="local-runtime", production=mode==="production-synthetic";
if(local){
 assert.equal(u.protocol,"http:");
 assert.equal(u.hostname,"127.0.0.1");
 assert.ok(u.port,"explicit loopback port required");
}else if(production){
 assert.equal(u.origin,"https://trigenys-storage-api.lawrynnjennifer.workers.dev");
 assert.equal(process.env.STORAGE_CANARY_PRODUCTION_APPROVAL,"approved-synthetic-only");
}else{
 assert.match(u.hostname,/^trigenys-storage-staging-api\.[a-z0-9-]+\.workers\.dev$/);
 assert.equal(u.protocol,"https:");
}
assert.equal(u.origin,origin);
assert.equal(process.env.STORAGE_CANARY_CONFIRM,"isolated-synthetic-only");
const org=process.env.STORAGE_CANARY_ORG_A??"", other=process.env.STORAGE_CANARY_ORG_B??"";
const a=process.env.STORAGE_CANARY_SECRET_A??"", b=process.env.STORAGE_CANARY_SECRET_B??"";
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
assert.ok(uuid.test(org)&&uuid.test(other)&&org!==other,"two distinct synthetic organizations required");
assert.ok(a.length>=32&&b.length>=32&&a!==b,"distinct staging credentials required");
const school=randomUUID(), id=randomUUID(), second=randomUUID();
const app=production?"st02-canary":"storage-canary";
const path=(o=org,i=id,s=school)=>origin+"/v1/private-documents/"+app+"/"+o+"/"+s+"/"+i;
// Emit only synthetic identifiers before requests so operators can reconcile exact fixtures after cancellation.
if(production)console.log(JSON.stringify({event:"synthetic-fixture-scope",app,organizations:[org,other],school,documents:[id,second]}));
function pdf(label){
 const stream="BT /F1 12 Tf 50 100 Td ("+label+") Tj ET\n";
 const objects=["<< /Type /Catalog /Pages 2 0 R >>","<< /Type /Pages /Kids [3 0 R] /Count 1 >>","<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>","<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>","<< /Length "+Buffer.byteLength(stream)+" >>\nstream\n"+stream+"endstream"];
 let out="%PDF-1.7\n", offsets=[0];
 for(let i=0;i<objects.length;i++){offsets.push(Buffer.byteLength(out));out+=(i+1)+" 0 obj\n"+objects[i]+"\nendobj\n";}
 const xref=Buffer.byteLength(out);
 out+="xref\n0 6\n0000000000 65535 f \n"+offsets.slice(1).map(x=>String(x).padStart(10,"0")+" 00000 n \n").join("")+"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n"+xref+"\n%%EOF\n";
 return Buffer.from(out);
}
const bytes=pdf("Synthetic Storage canary"), changed=pdf("Different synthetic document");
const hash=x=>createHash("sha256").update(x).digest("hex");
const report=[];
async function call(name,url,method,key,expected,body,headers={}){
 const r=await fetch(url,{method,redirect:"error",signal:AbortSignal.timeout(20000),headers:{...(key?{"x-document-secret":key}:{}),...(body?{"content-type":"application/pdf","x-content-sha256":hash(body)}:{}),...headers},body});
 const data=Buffer.from(await r.arrayBuffer());
 assert.equal(r.status,expected,name+": unexpected status");
 assert.match(r.headers.get("cache-control")??"",/\bno-store\b/i,name+": no-store absent");
 assert.match(r.headers.get("cache-control")??"",/\bprivate\b/i,name+": private absent");
 assert.notEqual((r.headers.get("cf-cache-status")??"").toUpperCase(),"HIT",name+": unexpected cache hit");
 assert.equal(r.headers.get("access-control-allow-origin"),null,name+": CORS");
 report.push({name,status:r.status,cacheControl:r.headers.get("cache-control"),edgeCacheStatus:r.headers.get("cf-cache-status")});
 return {r,data};
}
try{
 await call("anonymous denied",path(),"GET","",404);
 const first=await call("create",path(),"PUT",a,200,bytes);
 const meta=JSON.parse(first.data.toString());
 assert.equal(meta.id,id);assert.equal(meta.state,"ready");assert.equal(meta.sha256,hash(bytes));assert.equal(meta.sizeBytes,bytes.length);
 await Promise.all([call("parallel retry A",path(),"PUT",a,200,bytes),call("parallel retry B",path(),"PUT",a,200,bytes)]);
 await call("different content rejected",path(),"PUT",a,409,changed);
 const downloaded=await call("authorized download",path(),"GET",a,200);
 assert.deepEqual(downloaded.data,bytes);assert.equal(downloaded.r.headers.get("content-type"),"application/pdf");
 assert.match(downloaded.r.headers.get("content-disposition")??"",/^attachment/);
 const repeat=await call("repeat download uncached",path(),"GET",a,200);
 assert.deepEqual(repeat.data,bytes);
 if(production)await call("anonymous denied after authorized read",path(),"GET","",404);
 await call("different org credential denied",path(),"GET",b,404);
 await call("different organization scope denied",path(other),"GET",a,404);
 await call("different school document absent",path(org,id,randomUUID()),"GET",a,404);
 await call("bad checksum",path(org,second),"PUT",a,422,bytes,{"x-content-sha256":"0".repeat(64)});
 await call("invalid MIME",path(org,second),"PUT",a,415,bytes,{"content-type":"image/webp"});
 await call("invalid envelope",path(org,second),"PUT",a,415,Buffer.from("invalid fixture"));
 await call("second org create",path(other,second),"PUT",b,200,bytes);
 await call("cross-org second document denied",path(other,second),"GET",a,404);
 await call("revoke A",path()+"/revoke","POST",a,200);
 await call("revoke A replay",path()+"/revoke","POST",a,200);
 await call("revoked A download denied",path(),"GET",a,404);
 await call("revoked A write denied",path(),"PUT",a,409,bytes);
 await call("revoke B",path(other,second)+"/revoke","POST",b,200);
 await call("revoked B download denied",path(other,second),"GET",b,404);
 console.log(JSON.stringify({result:"PASS",scope:production?"production synthetic HTTP contract":local?"isolated local Worker HTTP contract":"isolated staging HTTP contract",checks:report,cleanup:"logical revocation only; synthetic objects retained"},null,2));
}catch(e){
 // Best effort logical revocation, no deletion or raw error body/token logging.
 for(const [url,key] of [[path()+"/revoke",a],[path(other,second)+"/revoke",b]]){
  try{await fetch(url,{method:"POST",headers:{"x-document-secret":key},redirect:"error",signal:AbortSignal.timeout(10000)});}catch{}
 }
 console.error(JSON.stringify({result:"FAIL",checks:report,reason:e instanceof Error?e.name:"unknown",cleanup:"attempted logical revocation; verify exact synthetic tombstones"}));
 process.exitCode=1;
}
