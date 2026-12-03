// Isolated multi-Worker transport canary. Uses actual Storage named
// entrypoint + disposable consumer; not AppFactory production or live grants.
// No provider tokens, remote bindings, deployment, or credential fixtures.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {fileURLToPath} from "node:url";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const backend=fileURLToPath(new URL("../",import.meta.url));
const tmp=await mkdtemp(path.join(backend,".binding-canary-"));
const wrangler=path.join(backend,"node_modules",".bin","wrangler");
const storageConfig=path.join(tmp,"storage.json"),consumerConfig=path.join(tmp,"consumer.json");
const consumer=path.join(tmp,"consumer.mjs");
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
  d1_databases:[{binding:"DB",database_name:"storage-binding-fixture",database_id:"00000000-0000-4000-8000-000000000002"}],
  r2_buckets:[{binding:"MEDIA_BUCKET",bucket_name:"storage-binding-fixture"}],
  triggers:{crons:[]}
 }),{mode:0o600});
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
  "--persist-to",path.join(tmp,"state"),"--ip","127.0.0.1","--port",String(p)],{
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
