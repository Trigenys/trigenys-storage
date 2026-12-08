// Runs the exact Worker under Wrangler/workerd with disposable local D1/R2.
// No cloud credentials, remote bindings, deploy, production config or real data.
import assert from "node:assert/strict";
import {generateKeyPair,exportJWK,jwtVerify,SignJWT} from "jose";
import {spawn} from "node:child_process";
import {randomUUID,randomBytes,createHash} from "node:crypto";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
const backend=fileURLToPath(new URL("../",import.meta.url));
const tmp=await mkdtemp(path.join(backend,".local-canary-"));
const wrangler=path.join(backend,"node_modules",".bin","wrangler");
const config=path.join(tmp,"wrangler.json");
const persist=path.join(tmp,"state");
const cleanEnv={};
for(const k of ["PATH","HOME","USERPROFILE","SYSTEMROOT","TEMP","TMP","TMPDIR","CI","LANG","LC_ALL","GITHUB_ACTIONS","STORAGE_PG_BACKUP_PROBE"]){
 if(process.env[k])cleanEnv[k]=process.env[k];
}
cleanEnv.CI="true";cleanEnv.WRANGLER_SEND_METRICS="false";
const orgA=randomUUID(),orgB=randomUUID();
const backupSecret=randomBytes(32).toString("hex"), otherSecret=randomBytes(32).toString("hex"), bundleSecret=randomBytes(32).toString("hex");
// Isolated fixture performs several full checks/restores in a single minute.
// Explicit fixture-only budget; production defaults and rate-limit tests unchanged.
const grant=(secret)=>({transportSecretSha256:createHash("sha256").update(secret).digest("hex"),maxBytes:64*1024*1024,maxObjects:1000,maxObjectBytes:32*1024*1024,mode:"append-only",maxRequestsPerMinute:240,maxRequestsPerDay:5000});
const secretA=randomBytes(32).toString("hex"),secretB=randomBytes(32).toString("hex");
let server;
function run(command,args,env,timeout,stdio="ignore"){
 return new Promise((resolve,reject)=>{
  const child=spawn(command,args,{cwd:backend,env,stdio,detached:process.platform!=="win32"});
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;stop(child);},timeout);
  child.once("error",e=>{clearTimeout(timer);reject(e);});
  child.once("exit",(code)=>{clearTimeout(timer);if(code===0&&!timedOut)resolve();else reject(new Error(timedOut?"local canary subprocess deadline exceeded ("+timeout+" ms)":"local canary subprocess failed (exit "+String(code)+")"));});
 });
}
function stop(child){
 if(!child||child.exitCode!==null||!child.pid)return;
 try{if(process.platform!=="win32")process.kill(-child.pid,"SIGKILL");else child.kill();}catch{}
}
async function port(){
 const s=createServer();await new Promise((res,rej)=>{s.once("error",rej);s.listen(0,"127.0.0.1",res);});
 const n=s.address().port;await new Promise(res=>s.close(res));return n;
}
try{
 // Generated test-only wrapper; production entrypoint stays unchanged.
 const localEntry=path.join(tmp,"removal-fixture.mjs");
 const fixtureToken=randomBytes(32).toString("hex");
 const signing=await generateKeyPair("ES256",{extractable:true});
 const fixtureSigningJwk=await exportJWK(signing.privateKey), receiptChallenge=randomUUID();
 await writeFile(localEntry,`import worker from ${JSON.stringify(path.join(backend,"src","worker.ts"))};
 import {qualifyLocalRemoval} from ${JSON.stringify(path.join(backend,"scripts","private-document-removal-fixture.mjs"))};
 let invoked=false;
 export default {async fetch(request,env){
  if(new URL(request.url).pathname!=="/__local-removal-fixture")return worker.fetch(request,env);
  if(request.method!=="POST"||request.headers.get("x-fixture-token")!==${JSON.stringify(fixtureToken)}||invoked)return new Response(null,{status:404});
  invoked=true;
  try{return Response.json(await qualifyLocalRemoval(env,${JSON.stringify(orgA)},${JSON.stringify(secretA)},${JSON.stringify(fixtureSigningJwk)},${JSON.stringify(receiptChallenge)},async identity=>({...identity,referenceRevision:"7",protectionRevision:0,fixturePolicy:"synthetic-foundation-v1"}),async identity=>({...identity,referenceRevision:"3",legalHold:true})));}
  catch(e){return Response.json({result:"FAIL",reason:e instanceof Error?e.message:"unknown"},{status:500});}
 }};
 `,{mode:0o600});
 await writeFile(config,JSON.stringify({
  name:"storage-local-canary",main:localEntry,
  compatibility_date:"2026-10-01",workers_dev:false,
  d1_databases:[{binding:"DB",database_name:"storage-local-canary",database_id:"00000000-0000-4000-8000-000000000001",migrations_dir:path.join(backend,"migrations")}],
  r2_buckets:[{binding:"MEDIA_BUCKET",bucket_name:"storage-local-canary"}],
  vars:{LOCAL_REMOVAL_FIXTURE:"isolated-synthetic-only",LOCAL_REMOVAL_CONTEXT:"isolated-context-only",BACKUP_REPOSITORIES_ENABLED:"true",BACKUP_REPOSITORIES_JSON:JSON.stringify({ "fixture-a":{backupRepositories:{daily:grant(bundleSecret)}},"fixture-b":{backupRepositories:{daily:grant(otherSecret)}},"fixture-c":{backupRepositories:{daily:grant(backupSecret)}} }),PRIVATE_DOCUMENTS_ENABLED:"true",PRIVATE_DOCUMENT_GC_ADMISSION_ENABLED:"true",PRIVATE_DOCUMENT_SCOPES_JSON:JSON.stringify({
   ["storage-canary:"+orgA]:{secret:secretA,maxBytes:8388608},
   ["storage-canary:"+orgB]:{secret:secretB,maxBytes:8388608}
  })},triggers:{crons:[]}
 }),{mode:0o600});
 await run(wrangler,["d1","migrations","apply","DB","--local","--config",config,"--persist-to",persist],cleanEnv,90000);
 console.log("PASS local D1 migrations");
 const p=await port(),origin="http://127.0.0.1:"+p;
 server=spawn(wrangler,["dev","--local","--config",config,"--persist-to",persist,"--ip","127.0.0.1","--port",String(p)],{cwd:backend,env:cleanEnv,stdio:"ignore",detached:process.platform!=="win32"});
 let spawnError=false;server.on("error",()=>{spawnError=true;});
 let ready=false;
 for(let i=0;i<80;i++){
  if(spawnError||server.exitCode!==null)break;
  try{const r=await fetch(origin+"/health",{signal:AbortSignal.timeout(1000)});if(r.ok){await r.arrayBuffer();ready=true;break;}}catch{}
  await delay(500);
 }
 assert.ok(ready,"local Worker failed readiness");
 await run(process.execPath,[path.join(backend,"scripts","private-document-canary.mjs")],{
  ...cleanEnv,STORAGE_CANARY_MODE:"local-runtime",STORAGE_CANARY_CONFIRM:"isolated-synthetic-only",STORAGE_CANARY_ORIGIN:origin,
  STORAGE_CANARY_ORG_A:orgA,STORAGE_CANARY_ORG_B:orgB,STORAGE_CANARY_SECRET_A:secretA,STORAGE_CANARY_SECRET_B:secretB
 },120000,"inherit");
 // Verify the actual D1 journal after the existing HTTP canary. Only local
 // disposable data and count aggregates; no secrets or object keys emitted.
 const observation=await new Promise((resolve,reject)=>{
  const child=spawn(wrangler,["d1","execute","DB","--local","--config",config,"--persist-to",persist,"--json","--command",
    "SELECT count(*) AS attempts, sum(CASE WHEN a.state='in_flight' THEN 1 ELSE 0 END) AS unresolved, sum(CASE WHEN a.generation IS NULL OR g.generation IS NULL THEN 1 ELSE 0 END) AS unmatched FROM private_document_write_attempt a LEFT JOIN private_document_generation g ON (a.app,a.organization_id,a.establishment_id,a.document_id,a.generation)=(g.app,g.organization_id,g.establishment_id,g.document_id,g.generation)"],{cwd:backend,env:cleanEnv,stdio:["ignore","pipe","ignore"]});
  let stdout="";const timer=setTimeout(()=>{child.kill();reject(Error("local admission observation timed out"));},30000);
  child.stdout.on("data",b=>{stdout+=b.toString();});
  child.once("error",e=>{clearTimeout(timer);reject(e);});
  child.once("exit",code=>{clearTimeout(timer);try{assert.equal(code,0);resolve(JSON.parse(stdout));}catch(e){reject(e);}});
 });
 const row=observation[0].results[0];
 assert.ok(Number.isInteger(row.attempts)&&row.attempts>=2,"missing D1 write journal");
 assert.equal(row.unresolved,0,"unexpected unresolved local canary writes");
 assert.equal(row.unmatched,0,"local write generation missing or mismatched");
 console.log(JSON.stringify({result:"PASS",probe:"private-document-write-admission-local",attempts:row.attempts,unresolved:row.unresolved,unmatched:row.unmatched,productionApproved:false}));
 // Exercise the new SQL protection journal on a generated, revoked local
 // document from the existing HTTP canary. No public protection endpoint.
 async function protectionSql(command){
  return new Promise((resolve,reject)=>{
   const child=spawn(wrangler,["d1","execute","DB","--local","--config",config,"--persist-to",persist,"--json","--command",command],{cwd:backend,env:cleanEnv,stdio:["ignore","pipe","ignore"]});
   let stdout="";const timer=setTimeout(()=>{child.kill();reject(Error("local protection probe timed out"));},30000);
   child.stdout.on("data",b=>{stdout+=b.toString();});
   child.once("error",e=>{clearTimeout(timer);reject(e);});
   child.once("exit",code=>{clearTimeout(timer);try{assert.equal(code,0);resolve(JSON.parse(stdout));}catch(e){reject(e);}});
  });
 }
 // All IDs originate from the disposable harness, never from a caller.
 const requestId=randomUUID(),holdId=randomUUID(),approvalRef=randomUUID();
 await protectionSql(`INSERT INTO private_document_protection_event
  (app,organization_id,establishment_id,document_id,generation,revision,request_id,action,hold_id,approval_ref)
  SELECT g.app,g.organization_id,g.establishment_id,g.document_id,g.generation,1,'${requestId}','hold','${holdId}','${approvalRef}'
  FROM private_document_generation g JOIN private_document d ON (g.app,g.organization_id,g.establishment_id,g.document_id)=(d.app,d.organization_id,d.establishment_id,d.id)
  WHERE g.app='storage-canary' AND g.organization_id='${orgA}' AND d.state='revoked' LIMIT 1`);
 const protection=await protectionSql("SELECT count(*) AS events, sum(CASE WHEN p.action='hold' AND d.state='revoked' THEN 1 ELSE 0 END) AS protectedRevoked FROM private_document_protection_event p JOIN private_document d ON (p.app,p.organization_id,p.establishment_id,p.document_id)=(d.app,d.organization_id,d.establishment_id,d.id)");
 assert.equal(protection[0].results[0].events,1);
 assert.equal(protection[0].results[0].protectedRevoked,1);
 console.log(JSON.stringify({result:"PASS",probe:"private-document-protection-local",events:1,protectedRevoked:1,productionApproved:false}));
 const removal=await fetch(origin+"/__local-removal-fixture",{method:"POST",headers:{"x-fixture-token":fixtureToken},signal:AbortSignal.timeout(30000)});
 const removalReport=await removal.json();
 assert.equal(removal.status,200,JSON.stringify(removalReport));
 assert.equal(removalReport.result,"PASS");
 assert.equal(removalReport.cases,12);
 assert.equal(removalReport.ordering.cases,18);
 assert.equal(removalReport.orderingContext.enabled,true);
 assert.equal(removalReport.orderingContext.cases,15);
 assert.equal(removalReport.orderingContext.distributedOrderingQualified,false);
 assert.equal(removalReport.uncertaintyReview.cases,5);
 assert.equal(removalReport.uncertaintyReview.modeledLostAcknowledgement,true);
 assert.equal(removalReport.uncertaintyReview.actualConcurrentIoQualified,false);
 const uncertainHoldRows=(await protectionSql("SELECT h.outcome,a.request_id AS admission,r.request_id,r.state,r.receipt_id FROM gc_local_removal_fixture r JOIN gc_local_order_admission a ON (a.generation,a.request_id)=(r.generation,r.request_id) JOIN gc_local_order_hold h ON h.generation=r.generation WHERE r.state='uncertain'"))[0].results;
 assert.equal(uncertainHoldRows.length,1);
 assert.equal(uncertainHoldRows[0].outcome,"pending_review");
 assert.equal(uncertainHoldRows[0].admission,uncertainHoldRows[0].request_id);
 assert.equal(uncertainHoldRows[0].receipt_id,null);
 const uncertainContext=(await protectionSql("SELECT c.context_json,c.hold_request_id,h.outcome,r.request_id,r.state,r.receipt_id FROM gc_local_order_context c JOIN gc_local_order_hold h ON (h.request_id,h.generation)=(c.hold_request_id,c.generation) JOIN gc_local_removal_fixture r ON (r.request_id,r.generation)=(c.request_id,c.generation) WHERE c.stage='uncertain'"))[0].results;
 assert.equal(uncertainContext.length,1);
 const context=JSON.parse(uncertainContext[0].context_json);
 assert.equal(context.requestId,uncertainHoldRows[0].request_id);
 assert.equal(context.holdRequestId,uncertainContext[0].hold_request_id);
 assert.equal(uncertainContext[0].outcome,"pending_review");
 assert.equal(uncertainContext[0].state,"uncertain");
 assert.equal(uncertainContext[0].receipt_id,null);

 for(const name of ["reservation-cancelled-before-admission","admission-first-hold-durable-pending","concurrent-order-consistent","no-removal-receipt-for-reservation-or-admission"])
  assert.ok(removalReport.ordering.checks.includes(name),name);
 assert.equal(removalReport.ordering.concurrentHoldOutcome,removalReport.ordering.concurrentAdmissionWon?"pending_review":"applied");
 assert.equal(removalReport.ordering.allBytesPreserved,true);
 assert.equal(removalReport.ordering.providerInFlightOrderingQualified,false);
 assert.equal(removalReport.authenticatedReceipt,false);
 assert.equal(removalReport.productionApproved,false);
 console.log(JSON.stringify(removalReport));
 // Independent consumer verification using the runner-held public key and
 // exact D1 journal row, not a key or expected identity supplied by the token.
 assert.equal(removalReport.signedFixtureReceipt,true);
 assert.equal(removalReport.contextBinding.enabled,true);
 assert.equal(removalReport.contextBinding.cases,8);
 assert.equal(removalReport.contextBinding.consumerReferenceGraphCertified,false);
 const orderingRows=(await protectionSql("SELECT c.stage,c.context_json,c.hold_request_id,h.outcome,h.generation FROM gc_local_order_context c JOIN gc_local_order_hold h ON (h.request_id,h.generation)=(c.hold_request_id,c.generation) ORDER BY c.stage"))[0].results;
 assert.equal(orderingRows.length,3);
 assert.deepEqual(orderingRows.map(row=>row.stage).sort(),["admitted","reserved","uncertain"]);
 for(const row of orderingRows){
  const context=JSON.parse(row.context_json);
  assert.equal(context.holdRequestId,row.hold_request_id);
  assert.equal(context.generation,row.generation);
  assert.equal(context.stage,row.stage);
  assert.equal(context.legalHold,true);
  assert.equal(row.outcome,row.stage==="reserved"?"applied":"pending_review");
 }
 const evidenceRows=(await protectionSql("SELECT r.*,s.token FROM gc_local_removal_fixture r LEFT JOIN gc_local_signed_receipt s ON r.receipt_id=s.receipt_id ORDER BY r.state"))[0].results;
 assert.equal(evidenceRows.length,2);
 const positive=evidenceRows.find(x=>x.state==="receipted"),uncertain=evidenceRows.find(x=>x.state==="uncertain");
 assert.ok(positive?.token);assert.equal(uncertain?.token,null);assert.equal(uncertain?.receipt_id,null);
 const expected={schema:2,scope:JSON.parse(positive.scope_json),generation:positive.generation,requestId:positive.request_id,
  receiptId:positive.receipt_id,sha256:positive.sha256,sizeBytes:positive.size_bytes,outcome:"observed_local_absence",
  challenge:receiptChallenge,fixtureOnly:true,removalAuthorized:false,quotaReleaseAuthorized:false,
  referenceRevision:"7",protectionRevision:0,fixturePolicy:"synthetic-foundation-v1"};
 assert.equal(expected.scope[0],"storage-canary");assert.equal(expected.scope[1],orgA);
 const contextRows=(await protectionSql("SELECT request_id,context_json FROM gc_local_review_context"))[0].results;
 assert.equal(contextRows.length,1);assert.equal(contextRows[0].request_id,expected.requestId);
 assert.deepEqual(JSON.parse(contextRows[0].context_json),{scope:expected.scope,generation:expected.generation,
  requestId:expected.requestId,sha256:expected.sha256,sizeBytes:expected.sizeBytes,challenge:receiptChallenge,
  referenceRevision:"7",protectionRevision:0,fixturePolicy:"synthetic-foundation-v1"});
 const verify=async(token,identity=expected,key=signing.publicKey,now=new Date())=>{
  const {payload,protectedHeader}=await jwtVerify(token,key,{algorithms:["ES256"],typ:"storage-local-receipt+jwt",
   issuer:"trigenys-storage-local-fixture",audience:"storage-qualification-consumer",requiredClaims:["iat","exp"],maxTokenAge:300,currentDate:now});
  assert.deepEqual(protectedHeader,{alg:"ES256",typ:"storage-local-receipt+jwt"});
  const {iss,aud,iat,exp,...claims}=payload;
  assert.ok(Number.isInteger(iat)&&Number.isInteger(exp)&&exp-iat===300);
  assert.deepEqual(claims,identity);
  return claims;
 };
 const signedChecks=[];
 const pass=(name)=>signedChecks.push(name);
 await verify(positive.token);pass("trusted-key-exact-journal");
 await verify(positive.token);pass("idempotent-verification");
 assert.equal(uncertain.token,null);pass("uncertain-absence-unsigned");
 const wrongSigningKey=await generateKeyPair("ES256");
 await assert.rejects(verify(positive.token,expected,wrongSigningKey.publicKey));pass("wrong-key-rejected");
 const parts=positive.token.split(".");
 const changed=Buffer.from(JSON.stringify({...expected,receiptId:randomUUID()})).toString("base64url");
 await assert.rejects(verify([parts[0],changed,parts[2]].join(".")));pass("tampered-payload-rejected");
 await assert.rejects(verify(positive.token,{...expected,scope:[expected.scope[0],orgB,...expected.scope.slice(2)]}));pass("foreign-organization-rejected");
 await assert.rejects(verify(positive.token,{...expected,generation:"0".repeat(32)}));pass("wrong-generation-rejected");
 await assert.rejects(verify(positive.token,{...expected,requestId:randomUUID()}));pass("wrong-request-rejected");
 await assert.rejects(verify(positive.token,{...expected,challenge:randomUUID()}));pass("wrong-challenge-rejected");
 await assert.rejects(verify(positive.token,expected,signing.publicKey,new Date(Date.now()+600000)));pass("expired-proof-rejected");
 const forgeFixture=async(claims,audience="storage-qualification-consumer")=>new SignJWT(claims)
  .setProtectedHeader({alg:"ES256",typ:"storage-local-receipt+jwt"}).setIssuer("trigenys-storage-local-fixture")
  .setAudience(audience).setIssuedAt().setExpirationTime("5m").sign(signing.privateKey);
 await assert.rejects(verify(await forgeFixture({...expected,outcome:"uncertain_absence"})));pass("signed-uncertain-outcome-rejected");
 await assert.rejects(verify(await forgeFixture({...expected,quotaReleaseAuthorized:true})));pass("signed-quota-authority-rejected");
 await assert.rejects(verify(await forgeFixture(expected,"other-consumer")));pass("wrong-audience-rejected");
 const replayRows=(await protectionSql("SELECT token FROM gc_local_signed_receipt"))[0].results;
 assert.equal(replayRows.length,1);assert.equal(replayRows[0].token,positive.token);pass("persisted-token-replay-stable");
 await assert.rejects(verify(positive.token,{...expected,referenceRevision:"6"}));pass("stale-consumer-revision-rejected");
 await assert.rejects(verify(positive.token,{...expected,protectionRevision:1}));pass("stale-provider-revision-rejected");
 await assert.rejects(verify(positive.token,{...expected,fixturePolicy:"production"}));pass("other-policy-rejected");
 assert.equal(signedChecks.length,17);
 console.log(JSON.stringify({result:"PASS",probe:"private-document-signed-fixture-receipt",cases:signedChecks.length,checks:signedChecks,
  issuer:"local-fixture",independentVerifier:true,authenticatedProductionReceipt:false,productionApproved:false,quotaReleaseAuthorized:false}));

 // Real Restic client against the same isolated workerd/R2/D1 runtime.
 const repo=origin+"/v1/backup-repositories/fixture-c/daily/";
 const env={...cleanEnv,RESTIC_REPOSITORY:"rest:"+repo,RESTIC_REST_USERNAME:"fixture-c",RESTIC_REST_PASSWORD:backupSecret,RESTIC_PASSWORD:randomBytes(32).toString("hex"),RESTIC_CACHE_DIR:path.join(tmp,"restic-cache")};
 const input=path.join(tmp,"input.bin"),output=path.join(tmp,"restore");
 await writeFile(input,randomBytes(1024*1024));
 await run("restic",["init"],env,60000,"inherit");
 await run("restic",["backup",input],env,60000,"inherit");
 await run("restic",["check","--read-data"],env,60000,"inherit");
 await run("restic",["restore","latest","--target",output],env,60000,"inherit");
 const {readFile,chmod}=await import("node:fs/promises");
 assert.deepEqual(await readFile(path.join(output,input)),await readFile(input));
 const auth="Basic "+Buffer.from("fixture-c:"+backupSecret).toString("base64");
 const wrong=await fetch(origin+"/v1/backup-repositories/fixture-b/daily/config",{headers:{authorization:auth}});assert.equal(wrong.status,401);
 const cfg=await fetch(repo+"config",{headers:{authorization:auth}});assert.equal(cfg.status,200);const raw=await cfg.arrayBuffer();
 const range=await fetch(repo+"config",{headers:{authorization:auth,range:"bytes=0-7"}});assert.equal(range.status,206);assert.deepEqual(new Uint8Array(await range.arrayBuffer()),new Uint8Array(raw.slice(0,8)));
 const retry=await fetch(repo+"config",{method:"POST",headers:{authorization:auth},body:raw});assert.equal(retry.status,200);
 const overwrite=await fetch(repo+"config",{method:"POST",headers:{authorization:auth},body:Buffer.from("different")});assert.equal(overwrite.status,409);
 assert.equal((await fetch(repo,{method:"DELETE",headers:{authorization:auth}})).status,403);
 assert.equal((await fetch(repo+"config",{method:"DELETE",headers:{authorization:auth}})).status,403);
 // Exercise the shared client itself against the same real repository, not another implementation.
 const transport=path.join(tmp,"basic-transport-password"),password=path.join(tmp,"basic-repository-password"),sharedConfig=path.join(tmp,"backup-config.json");
 await writeFile(transport,backupSecret+"\n",{mode:0o600});await writeFile(password,env.RESTIC_PASSWORD+"\n",{mode:0o600});
 await chmod(input,0o600);
 await run("python3",["-c","import importlib.util,os,sys,json,shutil,hashlib; from pathlib import Path; q=Path(sys.argv[1]); exe=Path(shutil.which('restic')).resolve(); p=Path(sys.argv[2]); d=dict(schema=1,origin=sys.argv[3],tenant='fixture-c',repository='daily',resticBinary=str(exe),resticSha256=hashlib.sha256(exe.read_bytes()).hexdigest(),transportPasswordFile=sys.argv[4],repositoryPasswordFile=sys.argv[5]); p.write_text(json.dumps(d)); p.chmod(0o600); spec=importlib.util.spec_from_file_location('backup',q); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m); exe,env,_=m.config(p,fixture=True); r=m.backup(exe,env,[Path(sys.argv[6])],'shared-client',full_check=True); assert r['byteRoundTrip']; print('PASS shared backup client against real Restic REST')",path.resolve(backend,"../clients/restic-backup.py"),sharedConfig,origin,transport,password,input],cleanEnv,120000,"inherit");
 // Independent fixture A for the recovery/PostgreSQL scenario. Its rate budget
 // is not consumed by the earlier basic HTTP + shared-client regression.
 const bundleEnv={...cleanEnv,RESTIC_REPOSITORY:"rest:"+origin+"/v1/backup-repositories/fixture-a/daily/",RESTIC_REST_USERNAME:"fixture-a",RESTIC_REST_PASSWORD:bundleSecret,RESTIC_PASSWORD:randomBytes(32).toString("hex"),RESTIC_CACHE_DIR:path.join(tmp,"bundle-cache")};
 await run("restic",["init","--repository-version=2"],bundleEnv,60000,"inherit");
 await writeFile(path.join(tmp,"transport-password"),bundleSecret+"\n",{mode:0o600});
 await writeFile(path.join(tmp,"repository-password"),bundleEnv.RESTIC_PASSWORD+"\n",{mode:0o600});
 console.log("PASS independent synthetic request budgets for basic and recovery scenarios");
 await writeFile(path.join(tmp,"anchor-transport"),otherSecret+"\n",{mode:0o600});
 // Aggregate only the synthetic recovery scope in the disposable D1 registry.
 async function bundleCapacity(){
  const [objects]=(await protectionSql("SELECT coalesce(sum(size_bytes),0) AS bytes,count(*) AS objects,coalesce(max(size_bytes),0) AS largestObjectBytes FROM backup_object WHERE tenant='fixture-a' AND repository='daily' AND state<>'deleted'"))[0].results;
  const [requests]=(await protectionSql("SELECT day,day_requests AS dailyRequests,minute,minute_requests AS minuteRequests FROM backup_request_budget WHERE tenant='fixture-a' AND repository='daily'"))[0].results;
  assert.ok(requests,"missing synthetic request counters");
  for(const n of [...Object.values(objects),...Object.values(requests)])assert.ok(Number.isSafeInteger(n)&&n>=0,"invalid synthetic capacity counter");
  return {...objects,...requests};
 }
 // Test-only transactional observation, installed in the disposable D1
 // database after repository initialization. No production migration or route.
 await protectionSql("CREATE TABLE fixture_backup_capacity_sample(bytes INTEGER NOT NULL, objects INTEGER NOT NULL, largest INTEGER NOT NULL)");
 await protectionSql("CREATE TABLE fixture_backup_rate_sample(minute INTEGER NOT NULL, requests INTEGER NOT NULL)");
 const capacityInsert="INSERT INTO fixture_backup_capacity_sample SELECT coalesce(sum(size_bytes),0),count(*),coalesce(max(size_bytes),0) FROM backup_object WHERE tenant='fixture-a' AND repository='daily' AND state<>'deleted'";
 await protectionSql(capacityInsert);
 for(const [event,row] of [["INSERT","NEW"],["UPDATE","NEW"],["DELETE","OLD"]]){
  await protectionSql("CREATE TRIGGER fixture_backup_capacity_"+event.toLowerCase()+" AFTER "+event+" ON backup_object WHEN "+row+".tenant='fixture-a' AND "+row+".repository='daily' BEGIN "+capacityInsert+"; END");
 }
 await protectionSql("INSERT INTO fixture_backup_rate_sample SELECT minute,minute_requests FROM backup_request_budget WHERE tenant='fixture-a' AND repository='daily'");
 for(const event of ["INSERT","UPDATE"]){
  await protectionSql("CREATE TRIGGER fixture_backup_rate_"+event.toLowerCase()+" AFTER "+event+" ON backup_request_budget WHEN NEW.tenant='fixture-a' AND NEW.repository='daily' BEGIN INSERT INTO fixture_backup_rate_sample VALUES(NEW.minute,NEW.minute_requests); END");
 }
 const capacityBefore=await bundleCapacity();
 console.log("START isolated recovery bundle and independent anchor canary");
 await run("python3",[path.resolve(backend,"../clients/test_recovery_bundle_local.py"),origin,tmp],cleanEnv,180000,"inherit");
 const capacityAfter=await bundleCapacity();
 const [peak]=(await protectionSql("SELECT max(bytes) AS bytes,max(objects) AS objects,max(largest) AS largest,count(*) AS samples FROM fixture_backup_capacity_sample"))[0].results;
 const [ratePeak]=(await protectionSql("SELECT max(requests) AS requests,count(*) AS samples FROM fixture_backup_rate_sample"))[0].results;
 for(const n of [...Object.values(peak),...Object.values(ratePeak)])assert.ok(Number.isSafeInteger(n)&&n>0,"invalid peak sample");
 assert.ok(peak.samples>1&&ratePeak.samples>1,"missing transactional samples");
 assert.ok(peak.bytes>=capacityAfter.bytes&&peak.objects>=capacityAfter.objects&&peak.largest>=capacityAfter.largestObjectBytes,"peak below final usage");
 assert.ok(ratePeak.requests>=capacityAfter.minuteRequests,"peak below final rate counter");
 const dailyDelta=capacityBefore.day===capacityAfter.day?capacityAfter.dailyRequests-capacityBefore.dailyRequests:null;
 assert.ok(dailyDelta===null||dailyDelta>0,"invalid daily counter delta");
 assert.ok(capacityAfter.bytes>capacityBefore.bytes&&capacityAfter.objects>capacityBefore.objects,"missing retained backup objects");
 console.log(JSON.stringify({probe:"storage-recovery-bundle-capacity",scope:"fixture-a/daily",before:capacityBefore,after:capacityAfter,
  retainedAddedBytes:capacityAfter.bytes-capacityBefore.bytes,retainedAddedObjects:capacityAfter.objects-capacityBefore.objects,
  dailyRequestsDelta:dailyDelta,peakMinuteRequests:ratePeak.requests,peakObjectOccupancy:peak.objects,peakBytes:peak.bytes,peakLargestObjectBytes:peak.largest,
  occupancySamples:peak.samples,rateSamples:ratePeak.samples,productionApproved:false,
  limitation:"whole synthetic bundle and verification; transactional registry peaks, not physical R2 or Insight production capacity"}));
 console.log("PASS real Restic init/backup/check/restore, isolation, ranges and immutable retry");
 console.log("PASS local workerd/D1/R2 HTTP canary (emulators, not hosted Cloudflare)");
}finally{
 if(server){const exited=new Promise(res=>{if(server.exitCode!==null)res();else server.once("exit",res);});stop(server);await Promise.race([exited,delay(2000)]);}
 await rm(tmp,{recursive:true,force:true,maxRetries:3});
}
