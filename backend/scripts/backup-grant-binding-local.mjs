// Isolated multi-Worker transport canary. Uses actual Storage named
// entrypoint + disposable consumer; not AppFactory production or live grants.
// No provider tokens, remote bindings, deployment, or credential fixtures.
import assert from "node:assert/strict";
import {spawn,execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdtemp,writeFile,rm,mkdir,copyFile} from "node:fs/promises";
import {createServer} from "node:net";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const backend=fileURLToPath(new URL("../",import.meta.url));
const tmp=await mkdtemp(path.join(backend,".binding-canary-"));
const wrangler=path.join(backend,"node_modules",".bin","wrangler");
const storageConfig=path.join(tmp,"storage.json"),consumerConfig=path.join(tmp,"consumer.json");
const consumer=path.join(tmp,"consumer.mjs");
const migrationsDir=path.join(tmp,"migrations"),persist=path.join(tmp,"state");
const execute=promisify(execFile);
const env={CI:"true",WRANGLER_SEND_METRICS:"false"};
for(const k of ["PATH","HOME","USERPROFILE","SYSTEMROOT","TEMP","TMP","TMPDIR","LANG","LC_ALL"])
 if(process.env[k])env[k]=process.env[k];
const target="https://storage.internal/v1/internal/backup-grants/virtual-learn/authority";
let child,tail="";
function stop(){
 if(!child?.pid||child.exitCode!==null||child.signalCode!==null)return;
 try{if(process.platform!=="win32")process.kill(-child.pid,"SIGKILL");else child.kill();}catch{}
}
async function port(){
 const s=createServer();await new Promise((res,rej)=>{s.once("error",rej);s.listen(0,"127.0.0.1",res);});
 const n=s.address().port;await new Promise(res=>s.close(res));return n;
}
try{
 await writeFile(storageConfig,JSON.stringify({
  name:"storage-binding-fixture",main:path.join(backend,"src","backup-grant-entrypoint.mjs"),
  compatibility_date:"2026-10-01",workers_dev:false,
  d1_databases:[{binding:"DB",database_name:"storage-binding-fixture",database_id:"00000000-0000-4000-8000-000000000002",migrations_dir:migrationsDir}],
  r2_buckets:[{binding:"MEDIA_BUCKET",bucket_name:"storage-binding-fixture"}],
  triggers:{crons:[]}
 }),{mode:0o600});
 // Reuse the canonical SQL and shared synthetic seed in actual local D1.
 // Stage the historical journal, then expose only migration 0007.
 const oldMigrations=["0001_media_registry.sql","0002_media_variants.sql","0003_cloudinary_migration_queue.sql","0004_end_user_ownership.sql","0005_private_document.sql","0006_backup_repository.sql"];
 const nextMigration="0007_backup_grant_lifecycle.sql";
 await mkdir(migrationsDir);
 const copyMigration=name=>copyFile(path.join(backend,"migrations",name),path.join(migrationsDir,name));
 for(const name of oldMigrations)await copyMigration(name);
 const local=async args=>(await execute(wrangler,[...args,"--local","--config",storageConfig,"--persist-to",persist],{cwd:tmp,env,timeout:30000,maxBuffer:1024*1024})).stdout;
 const migrate=()=>local(["d1","migrations","apply","DB"]);
 const query=async sql=>{
  const result=JSON.parse(await local(["d1","execute","DB","--json","--command",sql]));
  assert.ok(result.every(x=>x.success));
  return result.map(x=>x.results);
 };
 const tables=["media","media_migrations","private_document","backup_object","backup_request_budget"];
 const snapshot=()=>query(tables.map(t=>"SELECT * FROM "+t+" ORDER BY rowid").join(";"));
 const schema=async()=>(await query("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name"))[0];
 const journal=async()=>(await query("SELECT name FROM d1_migrations ORDER BY id"))[0].map(x=>x.name);
 await migrate();
 assert.deepEqual(await journal(),oldMigrations);
 await local(["d1","execute","DB","--file",path.join(backend,"test","fixtures","backup-grant-brownfield.sql")]);
 const historicalRows=await snapshot(),schemaBefore=await schema();
 assert.deepEqual(historicalRows.map(rows=>rows.length),[1,1,1,5,2]);
 assert.ok(!schemaBefore.some(x=>x.name==="backup_grant"));
 await copyMigration(nextMigration);
 await migrate();
 assert.deepEqual(await journal(),[...oldMigrations,nextMigration]);
 assert.deepEqual(await snapshot(),historicalRows);
 const afterSchema=await schema();
 assert.deepEqual(afterSchema.filter(x=>schemaBefore.some(old=>old.name===x.name)),schemaBefore);
 const empty=await query("SELECT count(*) AS n FROM backup_grant; SELECT count(*) AS n FROM backup_grant_audit");
 assert.deepEqual(empty,[[{n:0}],[{n:0}]]);
 await migrate();
 assert.deepEqual(await journal(),[...oldMigrations,nextMigration]);
 assert.deepEqual(await snapshot(),historicalRows);
 assert.deepEqual(await schema(),afterSchema);
 assert.deepEqual(await query("SELECT count(*) AS n FROM backup_grant; SELECT count(*) AS n FROM backup_grant_audit"),empty);
 console.log(JSON.stringify({probe:"backup-grant-brownfield-d1-local",status:"PASS",historicalTables:5,historicalRows:10,appliedMigrations:7,grantRows:0,auditRows:0,rerunNoDrift:true,productionApproved:false}));
 // Fixed synthetic probes, no pass-through of caller-selected URL or method.
 await writeFile(consumer,`
 export default {async fetch(request,env){
  switch(new URL(request.url).pathname){
   case "/ready":return new Response("ok");
   case "/named":return env.OBS.fetch("${target}");
   case "/public":return env.DEFAULT_STORAGE.fetch("${target}");
   case "/foreign":return env.OBS.fetch("${target.replace("virtual-learn","insight")}");
   case "/mutation":return env.OBS.fetch("${target}",{method:"POST",body:"{}"});
   case "/query":return env.OBS.fetch("${target}?scope=other");
   default:return new Response(null,{status:404});
  }
 }};
 `,{mode:0o600});
 await writeFile(consumerConfig,JSON.stringify({
  name:"appfactory-binding-fixture",main:consumer,compatibility_date:"2026-10-01",workers_dev:false,
  services:[{binding:"OBS",service:"storage-binding-fixture",entrypoint:"BackupGrantObserver"},
    {binding:"DEFAULT_STORAGE",service:"storage-binding-fixture"}],triggers:{crons:[]}
 }),{mode:0o600});
 const p=await port(),origin="http://127.0.0.1:"+p;
 child=spawn(wrangler,["dev","--local","--config",consumerConfig,"--config",storageConfig,
  "--persist-to",persist,"--ip","127.0.0.1","--port",String(p)],{
  cwd:tmp,env,stdio:["ignore","pipe","pipe"],detached:process.platform!=="win32"});
 let spawnFailed=false;child.once("error",()=>{spawnFailed=true;});
 for(const stream of [child.stdout,child.stderr])stream.on("data",b=>{tail=(tail+b.toString()).slice(-6000);});
 let ready=false;
 for(let i=0;i<60;i++){
  if(spawnFailed||child.exitCode!==null)break;
  try{const r=await fetch(origin+"/ready",{signal:AbortSignal.timeout(1000)});if(r.ok){await r.text();ready=true;break;}}catch{}
  await delay(500);
 }
 assert.ok(ready,"multi-Worker runtime did not start");
 const call=p=>fetch(origin+p,{signal:AbortSignal.timeout(5000)});
 const before=Math.floor(Date.now()/1000);
 const r=await call("/named");assert.equal(r.status,200);
 assert.equal(r.headers.get("cache-control"),"private, no-store");
 const j=await r.json();
 assert.deepEqual(Object.keys(j).sort(),["observedAt","repository","schema","state","tenant","version"]);
 assert.equal(j.schema,1);assert.equal(j.tenant,"virtual-learn");assert.equal(j.repository,"authority");
 assert.equal(j.version,null);assert.equal(j.state,"unknown");
 assert.ok(Number.isSafeInteger(j.observedAt)&&j.observedAt>=before&&j.observedAt<=Math.floor(Date.now()/1000));
 for(const p of ["/public","/foreign","/mutation","/query"]){const denied=await call(p);assert.equal(denied.status,404,p);await denied.arrayBuffer();}
 console.log("PASS actual Storage named entrypoint over local service binding; default/public route, foreign scope and mutations denied");
 console.log("LIMIT disposable consumer, authority disabled; no AppFactory hosted binding or active grant qualified");
}catch(e){
 // These configs contain no credentials; retain bounded local diagnostics.
 console.error(tail);throw e;
}finally{
 if(child){const exited=new Promise(res=>{if(child.exitCode!==null||child.signalCode!==null)res();else child.once("exit",res);});stop();await Promise.race([exited,delay(2000)]);}
 await rm(tmp,{recursive:true,force:true,maxRetries:3});
}
