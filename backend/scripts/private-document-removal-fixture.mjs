// Test-only local workerd fixture. Never imported by the production Worker.
// No external identifiers, arbitrary object keys, credentials or deletion endpoint.
// Dedicated disposable local D1/R2 namespace; generated PDF bytes exclusively.
import worker from "../src/worker.ts";
import {observePrivateProtection,recordPrivateProtection} from "../src/privateDocumentProtection.ts";

const ensure=(v,why)=>{if(!v)throw Error(why);};
const scope=(org,school,doc)=>["storage-canary",org,school,doc];
const pdf=new TextEncoder().encode("%PDF-1.7\nSynthetic removal canary only\n%%EOF\n");
const hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",b)),x=>x.toString(16).padStart(2,"0")).join("");
const uuid=()=>crypto.randomUUID();

export async function qualifyLocalRemoval(env,org,secret){
 // Caller is the generated local harness, not a production route.
 ensure(env.LOCAL_REMOVAL_FIXTURE==="isolated-synthetic-only","fixture disabled");
 const school=uuid(),sha=await hash(pdf),checks=[];
 const check=(name,v)=>{ensure(v,name);checks.push(name);};
 const db=env.DB;
 const sql=(q,...args)=>db.prepare(q).bind(...args).run();
 const get=(q,...args)=>db.prepare(q).bind(...args).first();
 // Fixture table only, intentionally absent from canonical migrations.
 await sql(`CREATE TABLE gc_local_removal_fixture(
   request_id TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE,
   scope_json TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
   state TEXT NOT NULL CHECK(state IN ('intent','receipted','uncertain')),
   receipt_id TEXT UNIQUE,
   CHECK((state='receipted')=(receipt_id IS NOT NULL))
 ) STRICT`);
 await sql(`CREATE TRIGGER gc_local_removal_immutable BEFORE UPDATE ON gc_local_removal_fixture
 WHEN OLD.state<>'intent' OR NEW.state NOT IN ('receipted','uncertain')
 OR NEW.request_id<>OLD.request_id OR NEW.generation<>OLD.generation
 OR NEW.scope_json<>OLD.scope_json OR NEW.sha256<>OLD.sha256 OR NEW.size_bytes<>OLD.size_bytes
 BEGIN SELECT RAISE(ABORT,'invalid fixture transition'); END`);
 await sql(`CREATE TRIGGER gc_local_removal_keep BEFORE DELETE ON gc_local_removal_fixture
 BEGIN SELECT RAISE(ABORT,'retain fixture evidence'); END`);
 async function seed(){
  const doc=uuid(),s=scope(org,school,doc),url="http://local.invalid/v1/private-documents/"+s.join("/");
  const call=(suffix,method,body)=>worker.fetch(new Request(url+suffix,{method,headers:{"x-document-secret":secret,
   ...(body?{"content-type":"application/pdf","x-content-sha256":sha}:{})},body}),env);
  ensure((await call("","PUT",pdf)).status===200,"create synthetic PDF");
  ensure((await call("/revoke","POST")).status===200,"revoke synthetic PDF");
  const row=await get("SELECT generation,object_key,sha256,size_bytes FROM private_document_generation WHERE (app,organization_id,establishment_id,document_id)=(?,?,?,?)",...s);
  const key="private-documents/v1/"+s.join("/")+".pdf";
  ensure(row&&row.object_key===key&&row.sha256===sha&&row.size_bytes===pdf.byteLength,"fixture registry mismatch");
  return {s,key,generation:row.generation,request:uuid(),call};
 }
 const protectionScope=x=>({app:x.s[0],organizationId:x.s[1],establishmentId:x.s[2],documentId:x.s[3],generation:x.generation});
 async function present(x){
  const object=await env.MEDIA_BUCKET.get(x.key);
  if(!object)return false;
  ensure(object.size===pdf.byteLength,"unexpected fixture bytes");
  ensure(await hash(await new Response(object.body).arrayBuffer())===sha,"unexpected fixture checksum");
  return true;
 }
 async function start(x){
  const p=await observePrivateProtection(db,protectionScope(x));
  // These are synthetic acceptance preconditions, not a policy approval.
  const row=await get(`SELECT d.state,(SELECT count(*) FROM private_document_write_attempt a WHERE a.generation=g.generation AND a.state='in_flight') AS unresolved,
   (SELECT count(*) FROM private_document_write_attempt a WHERE a.generation=g.generation AND a.state='settled') AS settled
   FROM private_document_generation g JOIN private_document d ON (g.app,g.organization_id,g.establishment_id,g.document_id)=(d.app,d.organization_id,d.establishment_id,d.id)
   WHERE g.generation=?`,x.generation);
  if(!p||p.activeHolds!==0||p.retentionFloorMs!==null||!row||row.state!=="revoked"||row.unresolved!==0||row.settled!==1)return false;
  ensure(await present(x),"fixture not present");
  await sql("INSERT INTO gc_local_removal_fixture VALUES(?,?,?,?,?,'intent',NULL)",x.request,x.generation,JSON.stringify(x.s),sha,pdf.byteLength);
  return true;
 }
 const status=x=>get("SELECT state,receipt_id FROM gc_local_removal_fixture WHERE request_id=? AND generation=?",x.request,x.generation);
 const finalize=async(x,acknowledged)=>{
  const prior=await status(x);
  if(!prior||prior.state!=="intent")return prior;
  if(await present(x))return prior;
  // Only this test process observed the actual R2 promise resolution.
  // An absent object without that observation never creates a receipt.
  await sql("UPDATE gc_local_removal_fixture SET state=?,receipt_id=? WHERE request_id=? AND generation=? AND state='intent'",
    acknowledged?"receipted":"uncertain",acknowledged?uuid():null,x.request,x.generation);
  return status(x);
 };
 const held=await seed(),positive=await seed(),uncertain=await seed();
 await recordPrivateProtection(db,protectionScope(held),{requestId:uuid(),approvalRef:uuid(),expectedRevision:0,change:{action:"hold",holdId:uuid()}});
 check("active-hold-blocks-fixture-intent",!await start(held));
 check("held-bytes-preserved",await present(held));
 check("positive-intent-durable",await start(positive)&&(await status(positive)).state==="intent");
 check("positive-bytes-present-before-removal",await present(positive));
 // Only exact keys of the freshly generated synthetic fixtures are used.
 await env.MEDIA_BUCKET.delete(positive.key);
 const receipt=await finalize(positive,true);
 check("actual-local-r2-absence-and-receipt",receipt.state==="receipted"&&typeof receipt.receipt_id==="string"&&!await present(positive));
 check("receipt-replay-stable",JSON.stringify(await finalize(positive,false))===JSON.stringify(receipt));
 check("ambiguous-intent-durable",await start(uncertain));
 await env.MEDIA_BUCKET.delete(uncertain.key);
 // Deliberately discard acknowledgement to model the crash/receipt gap.
 const missing=await finalize(uncertain,false);
 check("absence-without-ack-is-uncertain",missing.state==="uncertain"&&missing.receipt_id===null&&!await present(uncertain));
 check("uncertainty-replay-never-fabricates-receipt",(await finalize(uncertain,true)).state==="uncertain");
 check("held-object-still-present",await present(held));
 check("revoked-read-still-denied",(await positive.call("","GET")).status===404);
 check("revoked-reupload-still-denied",(await positive.call("","PUT",pdf)).status===409);
 return {result:"PASS",probe:"private-document-removal-local",cases:checks.length,checks,
  actualLocalR2:true,fixtureReceiptOnly:true,authenticatedReceipt:false,concurrentHoldOrderingQualified:false,
  productionApproved:false,quotaReleaseAuthorized:false};
}
