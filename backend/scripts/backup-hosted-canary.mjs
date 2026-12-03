// Explicit synthetic-only external runner, no provider admin credentials.
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {mkdtemp,writeFile,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
const origin="https://trigenys-storage-api.lawrynnjennifer.workers.dev";
assert.equal(process.env.BACKUP_CANARY_CONFIRM,"approved-synthetic-only");
const repo=process.env.BACKUP_CANARY_REPOSITORY??"";
assert.match(repo,/^run-[a-z0-9-]{1,32}$/);
const a=process.env.BACKUP_CANARY_SECRET_A??"",b=process.env.BACKUP_CANARY_SECRET_B??"";
assert.ok(/^[a-f0-9]{64}$/.test(a)&&/^[a-f0-9]{64}$/.test(b)&&a!==b);
const base=tenant=>origin+"/v1/backup-repositories/"+tenant+"/"+repo+"/";
const auth=(tenant,secret)=>"Basic "+Buffer.from(tenant+":"+secret).toString("base64");
async function call(url,method,authorization,status,body,extra={}){
 const r=await fetch(url,{method,redirect:"error",signal:AbortSignal.timeout(20000),headers:{...(authorization?{authorization}:{}),...extra},body});
 assert.equal(r.status,status);assert.match(r.headers.get("cache-control")??"",/no-store/);assert.equal(r.headers.get("access-control-allow-origin"),null);
 assert.notEqual((r.headers.get("cf-cache-status")??"").toUpperCase(),"HIT");
 return Buffer.from(await r.arrayBuffer());
}
const tmp=await mkdtemp(join(tmpdir(),"backup-canary-"));
const ta="backup-canary-a",tb="backup-canary-b",aa=auth(ta,a),ab=auth(tb,b);
console.log(JSON.stringify({scope:"synthetic-only",tenants:[ta,tb],repository:repo}));
try{
 const health=await fetch(origin+"/health",{redirect:"error",signal:AbortSignal.timeout(10000)});
 assert.equal(health.status,200);assert.equal((await health.json()).status,"ok");
 await call(base(ta)+"config","GET","",401);
 await call(base(ta)+"config","GET",aa,404); // refuse reused repository
 await call(base(tb)+"config","GET",ab,404);
 const input=join(tmp,"input.bin"),out=join(tmp,"restore");
 await writeFile(input,randomBytes(256*1024),{mode:0o600});
 const pw=randomBytes(32).toString("hex");
 const env={PATH:process.env.PATH,HOME:tmp,RESTIC_REPOSITORY:"rest:"+base(ta),RESTIC_REST_USERNAME:ta,RESTIC_REST_PASSWORD:a,RESTIC_PASSWORD:pw,GOMAXPROCS:"1",GOMEMLIMIT:"128MiB"};
 function run(...args){const r=spawnSync("restic",["--no-cache","-o","rest.connections=2",...args],{env,timeout:120000,encoding:"utf8",maxBuffer:1024*1024});assert.equal(r.status,0,"Restic operation failed (private output withheld)");}
 run("init","--repository-version=2");run("backup",input);run("check","--read-data");run("restore","latest","--target",out);
 assert.deepEqual(await readFile(join(out,input)),await readFile(input));
 const config=await call(base(ta)+"config","GET",aa,200);
 const range=await call(base(ta)+"config","GET",aa,206,undefined,{range:"bytes=0-7"});assert.deepEqual(range,config.subarray(0,8));
 await call(base(ta)+"config","GET","",401);await call(base(ta)+"config","GET",ab,401);await call(base(tb)+"config","GET",aa,401);
 await call(base(ta)+"config","POST",aa,200,config);await call(base(ta)+"config","POST",aa,409,Buffer.from("changed"));
 await call(base(ta),"DELETE",aa,403);await call(base(ta)+"config","DELETE",aa,403);
 console.log("HOSTED_BACKUP_CANARY_OK: encrypted synthetic round trip, isolation, cache, immutable retry; no real data");
}finally{await rm(tmp,{recursive:true,force:true});}
