// Test-only local workerd fixture. Never imported by the production Worker.
// No external identifiers, arbitrary object keys, credentials or deletion endpoint.
// Dedicated disposable local D1/R2 namespace; generated PDF bytes exclusively.
import worker from "../src/worker.ts";
import {importJWK,SignJWT} from "jose";
import {observePrivateProtection,recordPrivateProtection} from "../src/privateDocumentProtection.ts";

const ensure=(v,why)=>{if(!v)throw Error(why);};
const scope=(org,school,doc)=>["storage-canary",org,school,doc];
const pdf=new TextEncoder().encode("%PDF-1.7\nSynthetic removal canary only\n%%EOF\n");
const hash=async b=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",b)),x=>x.toString(16).padStart(2,"0")).join("");
const uuid=()=>crypto.randomUUID();

export async function qualifyLocalRemoval(env,org,secret,signerJwk,challenge,reviewContext,orderingContext){
 // Caller is the generated local harness, not a production route.
 ensure(env.LOCAL_REMOVAL_FIXTURE==="isolated-synthetic-only","fixture disabled");
 // Optional test-only handoff for the existing generated positive canary.
 // No caller-selected object, production endpoint or new removal operation.
 const bound=reviewContext!==undefined;
 ensure(!bound||(typeof reviewContext==="function"&&env.LOCAL_REMOVAL_CONTEXT==="isolated-context-only"),"context fixture disabled");
 const orderBound=orderingContext!==undefined;
 ensure(!orderBound||(bound&&typeof orderingContext==="function"&&env.LOCAL_REMOVAL_CONTEXT==="isolated-context-only"),"ordering context fixture disabled");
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
 // Candidate ordering only: claim means cancellable review reservation.
 // Admission is a separate durable fixture event; no object removal from
 // this subcampaign, including an admitted object. D1 does not enclose R2 I/O.
 await sql(`CREATE TABLE gc_local_order_claim(
  generation TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
  FOREIGN KEY(generation) REFERENCES private_document_generation(generation)
 ) STRICT`);
 await sql(`CREATE TABLE gc_local_order_admission(
  generation TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE,
  FOREIGN KEY(generation) REFERENCES gc_local_order_claim(generation)
 ) STRICT`);
 await sql(`CREATE TRIGGER gc_local_order_admission_guard BEFORE INSERT ON gc_local_order_admission
 BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM gc_local_order_claim WHERE generation=NEW.generation AND request_id=NEW.request_id)
    OR EXISTS(SELECT 1 FROM gc_local_order_hold WHERE generation=NEW.generation)
    OR EXISTS(SELECT 1 FROM private_document_protection_event WHERE generation=NEW.generation)
    OR EXISTS(SELECT 1 FROM private_document_write_attempt WHERE generation=NEW.generation AND state='in_flight')
  THEN RAISE(ABORT,'reservation not eligible for fixture admission') END;
 END`);
 await sql(`CREATE TABLE gc_local_order_hold(
  request_id TEXT PRIMARY KEY, generation TEXT NOT NULL,
  hold_id TEXT NOT NULL UNIQUE, approval_ref TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('applied','pending_review')),
  FOREIGN KEY(generation) REFERENCES private_document_generation(generation)
 ) STRICT`);
 await sql(`CREATE TRIGGER gc_local_order_claim_guard BEFORE INSERT ON gc_local_order_claim
 BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM gc_local_order_hold WHERE generation=NEW.generation)
    OR EXISTS(SELECT 1 FROM private_document_protection_event WHERE generation=NEW.generation)
    OR EXISTS(SELECT 1 FROM private_document_write_attempt WHERE generation=NEW.generation AND state='in_flight')
  THEN RAISE(ABORT,'protection or unresolved write exists') END;
 END`);
 await sql(`CREATE TRIGGER gc_local_order_hold_guard BEFORE INSERT ON gc_local_order_hold
 WHEN NEW.outcome<>CASE WHEN EXISTS(SELECT 1 FROM gc_local_order_admission WHERE generation=NEW.generation)
 THEN 'pending_review' ELSE 'applied' END
 BEGIN SELECT RAISE(ABORT,'hold decision inconsistent with claim'); END`);
 // Applied hold is committed with its request in the same D1 statement.
 // Pending is a durable unresolved request, not a successful protection.
 await sql(`CREATE TRIGGER gc_local_order_hold_apply AFTER INSERT ON gc_local_order_hold
 WHEN NEW.outcome='applied'
 BEGIN
 INSERT INTO private_document_protection_event
 (app,organization_id,establishment_id,document_id,generation,revision,request_id,action,hold_id,approval_ref)
 SELECT g.app,g.organization_id,g.establishment_id,g.document_id,g.generation,
  coalesce((SELECT max(revision) FROM private_document_protection_event WHERE generation=g.generation),0)+1,
  NEW.request_id,'hold',NEW.hold_id,NEW.approval_ref
 FROM private_document_generation g WHERE g.generation=NEW.generation;
 END`);
 for(const table of ["gc_local_order_claim","gc_local_order_admission","gc_local_order_hold"]){
  // Table names are fixed above; no request-derived SQL.
  for(const action of ["UPDATE","DELETE"])
   await sql(`CREATE TRIGGER ${table}_keep_${action.toLowerCase()} BEFORE ${action} ON ${table}
    BEGIN SELECT RAISE(ABORT,'retain ordering evidence'); END`);
 }
 const orderChecks=[],holdChangeCounts=[],handoffChecks=[];
 const handoffCheck=(name,v)=>{ensure(v,name);handoffChecks.push(name);};
 if(orderBound){
  await sql(`CREATE TABLE gc_local_order_context(
   request_id TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE,
   stage TEXT NOT NULL CHECK(stage IN ('reserved','admitted','uncertain')),
   hold_request_id TEXT NOT NULL UNIQUE, context_json TEXT NOT NULL,
   FOREIGN KEY(generation) REFERENCES gc_local_order_claim(generation)
  ) STRICT`);
  for(const action of ["UPDATE","DELETE"])
   await sql(`CREATE TRIGGER gc_local_order_context_keep_${action.toLowerCase()} BEFORE ${action} ON gc_local_order_context
    BEGIN SELECT RAISE(ABORT,'retain ordering context'); END`);
 }
 const ordered=(name,v)=>{ensure(v,name);orderChecks.push(name);};
 async function claim(x){
  const res=await sql(`INSERT INTO gc_local_order_claim(generation,request_id)
   SELECT g.generation,? FROM private_document_generation g JOIN private_document d
   ON (d.app,d.organization_id,d.establishment_id,d.id)=(g.app,g.organization_id,g.establishment_id,g.document_id)
   WHERE g.generation=? AND d.state='revoked'
   AND NOT EXISTS(SELECT 1 FROM gc_local_order_claim WHERE generation=g.generation)
   AND NOT EXISTS(SELECT 1 FROM gc_local_order_hold WHERE generation=g.generation)
   AND NOT EXISTS(SELECT 1 FROM private_document_protection_event WHERE generation=g.generation)
   AND NOT EXISTS(SELECT 1 FROM private_document_write_attempt WHERE generation=g.generation AND state='in_flight')
   AND EXISTS(SELECT 1 FROM private_document_write_attempt WHERE generation=g.generation AND state='settled')`,x.request,x.generation);
  ensure(res.meta?.changes===0||res.meta?.changes===1,"unconfirmed claim");
  return res.meta.changes===1;
 }
 async function admit(x){
  // Admission is a second atomic D1 statement. A prior applied hold cancels
  // eligibility, even if the historical reservation remains immutable.
  const res=await sql(`INSERT INTO gc_local_order_admission(generation,request_id)
   SELECT c.generation,c.request_id FROM gc_local_order_claim c
   JOIN private_document_generation g ON g.generation=c.generation
   JOIN private_document d ON (g.app,g.organization_id,g.establishment_id,g.document_id)=(d.app,d.organization_id,d.establishment_id,d.id)
   WHERE c.generation=? AND c.request_id=? AND d.state='revoked'
   AND NOT EXISTS(SELECT 1 FROM gc_local_order_admission WHERE generation=c.generation)
   AND NOT EXISTS(SELECT 1 FROM gc_local_order_hold WHERE generation=c.generation)
   AND NOT EXISTS(SELECT 1 FROM private_document_protection_event WHERE generation=c.generation)
   AND NOT EXISTS(SELECT 1 FROM private_document_write_attempt WHERE generation=c.generation AND state='in_flight')
   AND EXISTS(SELECT 1 FROM private_document_write_attempt WHERE generation=c.generation AND state='settled')`,x.generation,x.request);
  ensure(res.meta?.changes===0||res.meta?.changes===1,"unconfirmed fixture admission");
  return res.meta.changes===1;
 }
 async function requestHold(x,stage){
  const requestId=uuid(),holdId=uuid(),approvalRef=uuid();
  if(orderBound&&stage){
   // The callback receives only a generated witness, never an arbitrary key.
   // Bind the accepted consumer hold to the exact D1 request before applying
   // it. This is a provenance handoff, not a distributed transaction.
   const identity={stage,scope:x.s,generation:x.generation,requestId:x.request,
    holdRequestId:requestId,sha256:sha,sizeBytes:pdf.byteLength,challenge};
   const proposal=await orderingContext(structuredClone(identity));
   const valid=p=>p&&Object.keys(p).sort().join(",")==="challenge,generation,holdRequestId,legalHold,referenceRevision,requestId,scope,sha256,sizeBytes,stage"
    &&Object.entries(identity).every(([k,v])=>JSON.stringify(p[k])===JSON.stringify(v))
    &&p.legalHold===true&&typeof p.referenceRevision==="string"&&/^[1-9][0-9]{0,17}$/.test(p.referenceRevision);
   handoffCheck(stage+"-exact-consumer-hold-context",valid(proposal));
   handoffCheck(stage+"-foreign-hold-context-rejected",!valid({...proposal,holdRequestId:uuid()}));
   const reservation=await get("SELECT request_id FROM gc_local_order_claim WHERE generation=?",x.generation);
   const admission=await get("SELECT request_id FROM gc_local_order_admission WHERE generation=?",x.generation);
   handoffCheck(stage+"-actual-admission-stage-matched",reservation?.request_id===x.request&&
     (stage==="reserved"?admission===null:admission?.request_id===x.request));
   if(stage==="uncertain"){
    const state=await status(x);
    handoffCheck("uncertain-context-exact-unresolved-window",state?.state==="intent"&&state.receipt_id===null&&!await present(x));
   }
   await sql("INSERT INTO gc_local_order_context VALUES(?,?,?,?,?)",x.request,x.generation,stage,requestId,JSON.stringify(proposal));
   handoffCheck(stage+"-context-persisted-before-hold",(await get("SELECT context_json FROM gc_local_order_context WHERE hold_request_id=?",requestId))?.context_json===JSON.stringify(proposal));
  }
  const res=await sql(`INSERT INTO gc_local_order_hold
   SELECT ?,g.generation,?,?,CASE WHEN EXISTS(SELECT 1 FROM gc_local_order_admission WHERE generation=g.generation)
    THEN 'pending_review' ELSE 'applied' END
   FROM private_document_generation g WHERE g.generation=?`,requestId,holdId,approvalRef,x.generation);
  // D1 changes includes trigger side effects; never infer a business receipt
  // from that count alone. Confirm the exact committed request and event.
  const row=await get(`SELECT h.outcome,h.hold_id,h.approval_ref,
   (SELECT count(*) FROM private_document_protection_event p WHERE p.generation=h.generation
    AND p.request_id=h.request_id AND p.hold_id=h.hold_id AND p.approval_ref=h.approval_ref AND p.action='hold') AS matching_events
   FROM gc_local_order_hold h WHERE h.request_id=? AND h.generation=?`,requestId,x.generation);
  ensure(row&&row.hold_id===holdId&&row.approval_ref===approvalRef&&
   (row.outcome==="applied"||row.outcome==="pending_review"),"unconfirmed exact hold request");
  const applied=row.outcome==="applied";
  ensure(row.matching_events===(applied?1:0),"hold event mismatch");
  ensure(res.meta?.changes===(applied?2:1),"unexpected D1 trigger change count: "+String(res.meta?.changes));
  holdChangeCounts.push({outcome:row.outcome,changes:res.meta.changes,matchingEvents:row.matching_events});
  return row.outcome;
 }
 const holdFirst=await seed(),claimFirst=await seed(),admitFirst=await seed(),racing=await seed();
 ordered("hold-first-committed",await requestHold(holdFirst)==="applied");
 ordered("hold-first-blocks-claim",!await claim(holdFirst));
 ordered("hold-first-real-protection",(await observePrivateProtection(db,protectionScope(holdFirst)))?.activeHolds===1);
 ordered("claim-first-reservation-committed",await claim(claimFirst));
 ordered("reservation-first-hold-applied",await requestHold(claimFirst,"reserved")==="applied");
 ordered("reservation-cancelled-before-admission",!await admit(claimFirst));
 ordered("cancelled-reservation-real-protection",(await observePrivateProtection(db,protectionScope(claimFirst)))?.activeHolds===1);
 ordered("admission-first-reservation-committed",await claim(admitFirst));
 ordered("admission-first-exact-admission-committed",await admit(admitFirst));
 ordered("admission-first-hold-durable-pending",await requestHold(admitFirst,"admitted")==="pending_review");
 ordered("pending-not-falsely-applied",(await observePrivateProtection(db,protectionScope(admitFirst)))?.activeHolds===0);
 ordered("pending-request-blocks-second-admission",!await admit(admitFirst));
 // Both actual D1 calls are in flight concurrently at the JS boundary;
 // the runtime serializes admission versus hold after a review reservation.
 ordered("concurrent-review-reserved",await claim(racing));
 const [won,holdOutcome]=await Promise.all([admit(racing),requestHold(racing)]);
 ordered("concurrent-order-consistent",won?holdOutcome==="pending_review":holdOutcome==="applied");
 const observed=await observePrivateProtection(db,protectionScope(racing));
 ordered("concurrent-outcome-matches-protection",observed?.activeHolds===(won?0:1));
 const durable=await get("SELECT count(*) AS n FROM gc_local_order_hold WHERE generation IN (?,?,?,?)",holdFirst.generation,claimFirst.generation,admitFirst.generation,racing.generation);
 ordered("all-hold-requests-durable",durable?.n===4);
 ordered("all-ordering-objects-preserved",await present(holdFirst)&&await present(claimFirst)&&await present(admitFirst)&&await present(racing));
 ordered("no-removal-receipt-for-reservation-or-admission",!(await status(claimFirst))&&!(await status(admitFirst))&&!(await status(racing)));
 if(orderBound){
  const witness=await get(`SELECT count(*) AS n FROM gc_local_order_context c JOIN gc_local_order_hold h
   ON (h.request_id,h.generation)=(c.hold_request_id,c.generation)
   WHERE (c.stage='reserved' AND h.outcome='applied') OR (c.stage='admitted' AND h.outcome='pending_review')`);
  handoffCheck("both-exact-handoff-holds-durable",witness?.n===2);
 }
 const held=await seed(),positive=await seed(),uncertain=await seed();
 await recordPrivateProtection(db,protectionScope(held),{requestId:uuid(),approvalRef:uuid(),expectedRevision:0,change:{action:"hold",holdId:uuid()}});
 check("active-hold-blocks-fixture-intent",!await start(held));
 check("held-bytes-preserved",await present(held));
 // Obtain a consumer review context for the already generated positive
 // identity before the existing positive canary operation. Context binds
 // provenance only: the provider cannot certify the consumer reference graph.
 const contextChecks=[];
 const contextCheck=(name,v)=>{ensure(v,name);contextChecks.push(name);};
 const identity={scope:positive.s,generation:positive.generation,requestId:positive.request,sha256:sha,sizeBytes:pdf.byteLength,challenge};
 let context;
 if(bound){
  const valid=(x,expected)=>x&&Object.keys(x).sort().join(",")==="challenge,fixturePolicy,generation,protectionRevision,referenceRevision,requestId,scope,sha256,sizeBytes"
   &&JSON.stringify(x.scope)===JSON.stringify(expected.scope)&&x.generation===expected.generation&&x.requestId===expected.requestId
   &&x.sha256===expected.sha256&&x.sizeBytes===expected.sizeBytes&&x.challenge===expected.challenge
   &&typeof x.referenceRevision==="string"&&/^[1-9][0-9]{0,17}$/.test(x.referenceRevision)
   &&Number.isSafeInteger(x.protectionRevision)&&x.protectionRevision===0&&x.fixturePolicy==="synthetic-foundation-v1";
  // Give the callback a copy; it cannot change the canary's generated identity.
  const proposal=await reviewContext(structuredClone(identity));
  contextCheck("exact-generated-identity-and-review-context",valid(proposal,identity));
  contextCheck("wrong-generation-rejected",!valid({...proposal,generation:"0".repeat(32)},identity));
  contextCheck("wrong-request-rejected",!valid({...proposal,requestId:uuid()},identity));
  contextCheck("wrong-challenge-rejected",!valid({...proposal,challenge:uuid()},identity));
  contextCheck("wrong-provider-revision-rejected",!valid({...proposal,protectionRevision:1},identity));
  contextCheck("non-fixture-policy-rejected",!valid({...proposal,fixturePolicy:"production"},identity));
  const observed=await observePrivateProtection(db,protectionScope(positive));
  contextCheck("actual-provider-protection-revision-matched",observed?.revision===proposal.protectionRevision&&observed.activeHolds===0);
  context={...identity,referenceRevision:proposal.referenceRevision,protectionRevision:proposal.protectionRevision,fixturePolicy:proposal.fixturePolicy};
  await sql(`CREATE TABLE gc_local_review_context(
    request_id TEXT PRIMARY KEY, context_json TEXT NOT NULL,
    FOREIGN KEY(request_id) REFERENCES gc_local_removal_fixture(request_id)) STRICT`);
  for(const action of ["UPDATE","DELETE"])
   await sql(`CREATE TRIGGER gc_local_review_context_keep_${action.toLowerCase()} BEFORE ${action} ON gc_local_review_context
      BEGIN SELECT RAISE(ABORT,'retain fixture context'); END`);
 }
 check("positive-intent-durable",await start(positive)&&(await status(positive)).state==="intent");
 if(bound){
  await sql("INSERT INTO gc_local_review_context VALUES(?,?)",positive.request,JSON.stringify(context));
  contextCheck("context-persisted-before-existing-operation",(await get("SELECT context_json FROM gc_local_review_context WHERE request_id=?",positive.request))?.context_json===JSON.stringify(context));
 }
 check("positive-bytes-present-before-removal",await present(positive));
 // Only exact keys of the freshly generated synthetic fixtures are used.
 await env.MEDIA_BUCKET.delete(positive.key);
 const receipt=await finalize(positive,true);
 check("actual-local-r2-absence-and-receipt",receipt.state==="receipted"&&typeof receipt.receipt_id==="string"&&!await present(positive));
 check("receipt-replay-stable",JSON.stringify(await finalize(positive,false))===JSON.stringify(receipt));
 // Reuse the pre-existing ambiguous witness; no additional removal.
 // Admission precedes the existing R2 operation. Discard its acknowledgement
 // and introduce a hold in the unresolved receipt window.
 const uncertaintyChecks=[];
 const uncertaintyCheck=(name,v)=>{ensure(v,name);uncertaintyChecks.push(name);};
 uncertaintyCheck("uncertain-witness-exact-admission",await claim(uncertain)&&await admit(uncertain));
 check("ambiguous-intent-durable",await start(uncertain));
 await env.MEDIA_BUCKET.delete(uncertain.key);
 // Deliberately discard acknowledgement to model the crash/receipt gap.
 uncertaintyCheck("hold-during-unresolved-receipt-window-pending",await requestHold(uncertain,"uncertain")==="pending_review");
 uncertaintyCheck("pending-hold-not-represented-as-protected-bytes",(await observePrivateProtection(db,protectionScope(uncertain)))?.activeHolds===0&&!await present(uncertain));
 const missing=await finalize(uncertain,false);
 check("absence-without-ack-is-uncertain",missing.state==="uncertain"&&missing.receipt_id===null&&!await present(uncertain));
 check("uncertainty-replay-never-fabricates-receipt",(await finalize(uncertain,true)).state==="uncertain");
 const unresolved=await get(`SELECT a.request_id AS admission,h.outcome,r.state,r.receipt_id
   FROM gc_local_order_admission a JOIN gc_local_order_hold h ON h.generation=a.generation
   JOIN gc_local_removal_fixture r ON (r.generation,r.request_id)=(a.generation,a.request_id)
   WHERE a.generation=? AND a.request_id=?`,uncertain.generation,uncertain.request);
 uncertaintyCheck("exact-pending-hold-and-uncertain-journal",unresolved?.admission===uncertain.request&&unresolved.outcome==="pending_review"&&unresolved.state==="uncertain"&&unresolved.receipt_id===null);
 uncertaintyCheck("uncertain-hold-blocks-readmission",!await admit(uncertain));
 if(orderBound){
  const witness=await get(`SELECT c.stage,h.outcome,r.state,r.receipt_id,c.context_json
   FROM gc_local_order_context c JOIN gc_local_order_hold h ON (h.request_id,h.generation)=(c.hold_request_id,c.generation)
   JOIN gc_local_removal_fixture r ON (r.request_id,r.generation)=(c.request_id,c.generation)
   WHERE c.request_id=? AND c.generation=?`,uncertain.request,uncertain.generation);
  handoffCheck("uncertain-exact-handoff-and-pending-outcome-durable",witness?.stage==="uncertain"&&witness.outcome==="pending_review"&&witness.state==="uncertain"&&witness.receipt_id===null&&JSON.parse(witness.context_json).legalHold===true);
 }
 check("held-object-still-present",await present(held));
 check("revoked-read-still-denied",(await positive.call("","GET")).status===404);
 check("revoked-reupload-still-denied",(await positive.call("","PUT",pdf)).status===409);
 // Sign only the exact persisted, positive fixture receipt after fresh R2
 // absence. The generated ephemeral signing key is never a production key.
 const evidence=await get("SELECT * FROM gc_local_removal_fixture WHERE request_id=? AND generation=? AND state='receipted'",positive.request,positive.generation);
 ensure(evidence&&evidence.receipt_id===receipt.receipt_id&&!await present(positive),"positive receipt unavailable");
 const issuedAt=Math.floor(Date.now()/1000);
 const payload={schema:bound?2:1,scope:JSON.parse(evidence.scope_json),generation:evidence.generation,
  requestId:evidence.request_id,receiptId:evidence.receipt_id,sha256:evidence.sha256,sizeBytes:evidence.size_bytes,
  outcome:"observed_local_absence",challenge,fixtureOnly:true,removalAuthorized:false,quotaReleaseAuthorized:false};
 if(bound){
  const persisted=JSON.parse((await get("SELECT context_json FROM gc_local_review_context WHERE request_id=?",positive.request)).context_json);
  ensure(JSON.stringify(persisted)===JSON.stringify(context),"review context changed");
  Object.assign(payload,{referenceRevision:persisted.referenceRevision,protectionRevision:persisted.protectionRevision,fixturePolicy:persisted.fixturePolicy});
 }
 const signer=await importJWK(signerJwk,"ES256");
 const signed=await new SignJWT(payload).setProtectedHeader({alg:"ES256",typ:"storage-local-receipt+jwt"})
  .setIssuer("trigenys-storage-local-fixture").setAudience("storage-qualification-consumer")
  .setIssuedAt(issuedAt).setExpirationTime(issuedAt+300).sign(signer);
 await sql(`CREATE TABLE gc_local_signed_receipt(
  receipt_id TEXT PRIMARY KEY, token TEXT NOT NULL, FOREIGN KEY(receipt_id) REFERENCES gc_local_removal_fixture(receipt_id)
 ) STRICT`);
 await sql(`CREATE TRIGGER gc_local_signed_receipt_guard BEFORE INSERT ON gc_local_signed_receipt
 WHEN NOT EXISTS(SELECT 1 FROM gc_local_removal_fixture WHERE receipt_id=NEW.receipt_id AND state='receipted')
 OR EXISTS(SELECT 1 FROM gc_local_signed_receipt WHERE receipt_id=NEW.receipt_id)
 BEGIN SELECT RAISE(ABORT,'invalid fixture receipt'); END`);
 for(const action of ["UPDATE","DELETE"])
  await sql(`CREATE TRIGGER gc_local_signed_receipt_keep_${action.toLowerCase()} BEFORE ${action} ON gc_local_signed_receipt
   BEGIN SELECT RAISE(ABORT,'retain signed receipt'); END`);
 await sql("INSERT INTO gc_local_signed_receipt VALUES(?,?)",evidence.receipt_id,signed);
 ensure((await get("SELECT token FROM gc_local_signed_receipt WHERE receipt_id=?",evidence.receipt_id))?.token===signed,"signed receipt not durable");
 ensure((await get("SELECT count(*) AS n FROM gc_local_signed_receipt")).n===1,"unexpected signed receipts");
 return {result:"PASS",probe:"private-document-removal-local",cases:checks.length,checks,
  actualLocalR2:true,fixtureReceiptOnly:true,authenticatedReceipt:false,signedFixtureReceipt:true,concurrentHoldOrderingQualified:false,
  ordering:{cases:orderChecks.length,checks:orderChecks,concurrentAdmissionWon:won,concurrentHoldOutcome:holdOutcome,actualD1:true,allBytesPreserved:true,holdChangeCounts,providerInFlightOrderingQualified:false},
  contextBinding:{enabled:bound,cases:contextChecks.length,checks:contextChecks,consumerReferenceGraphCertified:false},
  orderingContext:{enabled:orderBound,cases:handoffChecks.length,checks:handoffChecks,distributedOrderingQualified:false},
  uncertaintyReview:{cases:uncertaintyChecks.length,checks:uncertaintyChecks,actualLocalR2:true,modeledLostAcknowledgement:true,actualConcurrentIoQualified:false,productionApproved:false,quotaReleaseAuthorized:false},
  productionApproved:false,quotaReleaseAuthorized:false};
}
