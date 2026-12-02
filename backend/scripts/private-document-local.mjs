// Runs the exact Worker under Wrangler/workerd with disposable local D1/R2.
// No cloud credentials, remote bindings, deploy, production config or real data.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomUUID,randomBytes} from "node:crypto";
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
for(const k of ["PATH","HOME","USERPROFILE","SYSTEMROOT","TEMP","TMP","TMPDIR","CI","LANG","LC_ALL"]){
 if(process.env[k])cleanEnv[k]=process.env[k];
}
cleanEnv.CI="true";cleanEnv.WRANGLER_SEND_METRICS="false";
const orgA=randomUUID(),orgB=randomUUID();
const secretA=randomBytes(32).toString("hex"),secretB=randomBytes(32).toString("hex");
let server;
function run(command,args,env,timeout,stdio="ignore"){
 return new Promise((resolve,reject)=>{
  const child=spawn(command,args,{cwd:backend,env,stdio,detached:process.platform!=="win32"});
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;stop(child);},timeout);
  child.once("error",e=>{clearTimeout(timer);reject(e);});
  child.once("exit",(code)=>{clearTimeout(timer);if(code===0&&!timedOut)resolve();else reject(new Error("local canary subprocess failed or timed out"));});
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
 await writeFile(config,JSON.stringify({
  name:"storage-local-canary",main:path.join(backend,"src","worker.ts"),
  compatibility_date:"2026-10-01",workers_dev:false,
  d1_databases:[{binding:"DB",database_name:"storage-local-canary",database_id:"00000000-0000-4000-8000-000000000001",migrations_dir:path.join(backend,"migrations")}],
  r2_buckets:[{binding:"MEDIA_BUCKET",bucket_name:"storage-local-canary"}],
  vars:{PRIVATE_DOCUMENTS_ENABLED:"true",PRIVATE_DOCUMENT_SCOPES_JSON:JSON.stringify({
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
 console.log("PASS local workerd/D1/R2 HTTP canary (emulators, not hosted Cloudflare)");
}finally{
 if(server){const exited=new Promise(res=>{if(server.exitCode!==null)res();else server.once("exit",res);});stop(server);await Promise.race([exited,delay(2000)]);}
 await rm(tmp,{recursive:true,force:true,maxRetries:3});
}
