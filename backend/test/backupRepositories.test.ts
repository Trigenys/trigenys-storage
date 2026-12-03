import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import worker,{equalSecrets,type Env} from "../src/worker.ts";
import {backupRepositories} from "../src/backupRepositories.ts";
import {adoptExistingGrant,resolveCandidateGrant} from "../src/backupGrantResolver.ts";
import {adoptGrant,transitionGrant} from "../src/backupGrantLifecycle.ts";
import registryOnly from "../src/backupRegistryOnly.ts";
const sha=(b:string|Uint8Array)=>createHash("sha256").update(b).digest("hex");
const a="fixture-alpha-transport-secret-0123456789",b="fixture-beta-transport-secret-0123456789";
const grant=(secret:string,mode="append-only",maxBytes=64,maxObjects=4)=>({transportSecretSha256:sha(secret),mode,maxBytes,maxObjects,maxObjectBytes:32});
function setup(){
 const db=new DatabaseSync(":memory:");
 db.exec(readFileSync(new URL("../migrations/0006_backup_repository.sql",import.meta.url),"utf8"));
 const objects=new Map<string,ArrayBuffer>();let lose=false,puts=0;
 const env:Env={BACKUP_REPOSITORIES_ENABLED:"true",BACKUP_REPOSITORIES_JSON:JSON.stringify({alpha:{backupRepositories:{daily:grant(a)}},beta:{backupRepositories:{daily:grant(b)}}}),
 DB:{prepare(sql){let args:string[]=[];const stmt={bind(...values:unknown[]){args=values as string[];return stmt;},
 async first<T>(){return(db.prepare(sql).get(...args)??null) as T|null;},async all<T>(){return{results:db.prepare(sql).all(...args) as T[]};},
 async run(){return{meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};return stmt;}},
 MEDIA_BUCKET:{async put(key,body,opts){assert.equal(opts?.onlyIf?.etagDoesNotMatch,"*");if(objects.has(key))return null;objects.set(key,body.slice(0));puts++;if(lose){lose=false;throw Error("lost R2 reply");}return{};},async get(key){const body=objects.get(key);return body?{size:body.byteLength,body:new Response(body).body!}:null;},async delete(key){objects.delete(key);}}};
 const call=(tail:string,method="GET",body?:string,opts:{tenant?:string;user?:string;secret?:string;headers?:Record<string,string>}={})=>worker.fetch(new Request("https://storage.test/v1/backup-repositories/"+(opts.tenant??"alpha")+"/daily/"+tail,{method,body,headers:{authorization:"Basic "+Buffer.from((opts.user??"alpha")+":"+(opts.secret??a)).toString("base64"),...opts.headers}}),env);
 const put=(kind:string,body:string)=>call(kind+"/"+sha(body),"POST",body);
 return{env,db,objects,call,put,lose:()=>{lose=true;},puts:()=>puts,close:()=>db.close()};
}
test("backup authorization, opt-in, immutability, v1/v2 and range contract",async()=>{const s=setup();try{
 s.env.BACKUP_REPOSITORIES_ENABLED="false";assert.equal((await s.call("config")).status,404);s.env.BACKUP_REPOSITORIES_ENABLED="true";
 assert.equal((await s.call("config","POST","config")).status,200);
 assert.equal((await s.call("config","POST","changed")).status,409);
 assert.equal((await s.call("config","GET",undefined,{tenant:"beta"})).status,401);
 assert.equal((await s.call("config","GET",undefined,{headers:{origin:"https://browser.test"}})).status,403);
 assert.equal((await s.call("config","HEAD")).headers.get("content-length"),"6");
 const r=await s.call("config","GET",undefined,{headers:{range:"bytes=2-4"}});assert.equal(r.status,206);assert.equal(await r.text(),"nfi");assert.equal(r.headers.get("cache-control"),"private, no-store");
 assert.equal((await s.call("config","GET",undefined,{headers:{range:"bytes=100-"}})).status,416);
 assert.equal((await s.put("data","pack")).status,200);
 assert.deepEqual(await (await s.call("data/")).json(),[sha("pack")]);
 assert.deepEqual(await(await s.call("data/","GET",undefined,{headers:{accept:"application/vnd.x.restic.rest.v2"}})).json(),[{name:sha("pack"),size:4}]);
 assert.equal((await s.call("data/"+sha("pack"),"DELETE")).status,403);
 assert.equal((await s.call("","DELETE")).status,403);
 assert.equal((await s.call("data/"+sha("different"),"POST","pack")).status,400);
 s.env.BACKUP_REPOSITORIES_JSON=JSON.stringify({alpha:{backupRepositories:{daily:grant(a)}},beta:{backupRepositories:{daily:grant(a)}}});
 assert.equal((await s.call("config")).status,401);
}finally{s.close();}});
test("atomic quota reservations include pending and concurrent writes, exact retry reconciles lost reply",async()=>{const s=setup();try{
 s.env.BACKUP_REPOSITORIES_JSON=JSON.stringify({alpha:{backupRepositories:{daily:grant(a,"append-only",9,2)}}});
 s.lose();assert.equal((await s.put("data","aaaa")).status,503);
 assert.equal((await s.call("data/"+sha("aaaa"))).status,404);
 assert.deepEqual(await(await s.call("data/")).json(),[]);
 const results=await Promise.all([s.put("data","bbbb"),s.put("data","cccc")]);assert.deepEqual(results.map(x=>x.status).sort(),[200,507]);
 assert.equal((await s.put("data","aaaa")).status,200);assert.equal(s.puts(),2);
 assert.equal((await s.put("data","aaaa")).status,200);assert.equal(s.puts(),2);
 const key=[...s.objects.keys()].find(k=>k.endsWith(sha("aaaa")))!;new Uint8Array(s.objects.get(key)!)[0]^=1;
 assert.equal((await s.call("data/"+sha("aaaa"))).status,503);
 s.objects.delete(key);assert.equal((await s.call("data/"+sha("aaaa"))).status,503);
}finally{s.close();}});
test("lock tombstones, read-only and explicit maintenance scopes",async()=>{const s=setup();try{
 assert.equal((await s.put("locks","lock")).status,200);
 assert.equal((await s.call("locks/"+sha("lock"),"DELETE")).status,200);
 assert.equal((await s.put("locks","lock")).status,409);
 assert.equal((await s.call("locks/"+sha("lock"))).status,404);
 assert.equal((await s.put("snapshots","snapshot")).status,200);
 s.env.BACKUP_REPOSITORIES_JSON=JSON.stringify({alpha:{backupRepositories:{daily:grant(a,"read-only")}}});
 assert.equal((await s.call("snapshots/"+sha("snapshot"))).status,200);
 assert.equal((await s.put("data","other")).status,403);
 assert.equal((await s.call("snapshots/"+sha("snapshot"),"DELETE")).status,403);
 s.env.BACKUP_REPOSITORIES_JSON=JSON.stringify({alpha:{backupRepositories:{daily:grant(a,"maintenance")}}});
 assert.equal((await s.call("snapshots/"+sha("snapshot"),"DELETE")).status,200);
 assert.equal((await s.call("snapshots/"+sha("snapshot"),"DELETE")).status,200);
 assert.equal((await s.call("snapshots/"+sha("snapshot"))).status,404);
}finally{s.close();}});

test("authenticated budget is atomic, scoped and rolls over; expired canaries denied before writes",async()=>{
 const s=setup();try{
 const g={...grant(a),maxRequestsPerMinute:2,maxRequestsPerDay:3};
 s.env.BACKUP_REPOSITORIES_JSON=JSON.stringify({alpha:{backupRepositories:{daily:g}},beta:{backupRepositories:{daily:grant(b)}}});
 const r=await Promise.all([s.call("config"),s.call("config"),s.call("config")]);
 assert.deepEqual(r.map(x=>x.status).sort(),[404,404,429]);
 assert.equal((await s.call("config","GET",undefined,{tenant:"beta",user:"beta",secret:b})).status,404);
 s.db.prepare("UPDATE backup_request_budget SET minute=minute-1 WHERE tenant='alpha'").run();
 assert.equal((await s.call("config")).status,404);
 assert.equal((await s.call("config")).status,429);
 s.db.prepare("UPDATE backup_request_budget SET minute=minute-1440,day=day-1 WHERE tenant='alpha'").run();
 assert.equal((await s.call("config")).status,404);
 const now=Math.floor(Date.now()/1000);
 s.env.BACKUP_REPOSITORIES_JSON=JSON.stringify({"backup-canary-a":{backupRepositories:{daily:{...grant(a),expiresAt:now-1}}}});
 assert.equal((await s.call("config","GET",undefined,{tenant:"backup-canary-a",user:"backup-canary-a"})).status,401);
 s.env.BACKUP_REPOSITORIES_JSON=JSON.stringify({"backup-canary-a":{backupRepositories:{daily:{...grant(a),expiresAt:now+7200}}}});
 assert.equal((await s.call("config","GET",undefined,{tenant:"backup-canary-a",user:"backup-canary-a"})).status,401);
 assert.equal(s.db.prepare("SELECT count(*) AS n FROM backup_request_budget WHERE tenant='backup-canary-a'").get()?.n,0);
 }finally{s.close();}
});

test("actual REST handler cutover: old inventory cannot resurrect revoked grant; unrelated tenant preserved",async()=>{
 const s=setup();try{
 s.db.exec(readFileSync(new URL("../migrations/0007_backup_grant_lifecycle.sql",import.meta.url),"utf8"));
 const now=Math.floor(Date.now()/1000),scope={tenant:"alpha",repository:"daily"};
 const raw=JSON.stringify({alpha:{backupRepositories:{daily:{...grant(a),expiresAt:now+600}}},beta:{backupRepositories:{daily:grant(b)}}});
 s.env.BACKUP_REPOSITORIES_JSON=raw;
 const managed=new Set(["alpha/daily"]);
 const resolver=(tenant:string,repository:string,time:number)=>resolveCandidateGrant(s.env.DB,raw,managed,{tenant,repository},time);
 const call=(tenant:string,secret:string,method="GET",body?:string)=>backupRepositories(new Request("https://fixture.test/v1/backup-repositories/"+tenant+"/daily/config",{method,body,headers:{authorization:"Basic "+Buffer.from(tenant+":"+secret).toString("base64")}}),s.env,equalSecrets,resolver);
 assert.equal((await call("alpha",a,"POST","config")).status,401);
 await adoptExistingGrant(s.env.DB,raw,scope,{approvalId:"fixture-adopt",now});
 assert.equal((await call("alpha",a,"POST","config")).status,200);
 assert.equal((await call("alpha",a)).status,200);
 assert.equal((await call("alpha",b)).status,401);
 assert.equal((await call("beta",b,"POST","other")).status,200);
 await transitionGrant(s.env.DB,scope,1,{kind:"renew",expiresAt:now+1200},{approvalId:"fixture-renew",now});
 assert.equal((await call("alpha",a)).status,200);
 assert.equal((await call("alpha",a,"DELETE")).status,403);
 await transitionGrant(s.env.DB,scope,2,{kind:"revoke"},{approvalId:"fixture-revoke",now});
 assert.equal((await call("alpha",a)).status,401);
 assert.equal((await call("alpha",a,"POST","config")).status,401);
 assert.equal((await call("beta",b)).status,200);
 assert.equal(s.objects.size,2);
 // Explicitly demonstrate why the legacy-only release must never be rolled
 // back into service following a registry cutover.
 assert.equal((await s.call("config")).status,200);
 // Failure of the selected resolver does not fall through to legacy.
 const failed=await backupRepositories(new Request("https://fixture.test/v1/backup-repositories/alpha/daily/config",{headers:{authorization:"Basic "+Buffer.from("alpha:"+a).toString("base64")}}),s.env,equalSecrets,async()=>{throw Error("fixture unavailable")});
 assert.equal(failed.status,401);
 }finally{s.close();}
});

test("registry-only candidate has separate data plane and never accepts old grants",async()=>{
 const old=setup(),fresh=setup();try{
 fresh.db.exec(readFileSync(new URL("../migrations/0007_backup_grant_lifecycle.sql",import.meta.url),"utf8"));
 const now=Math.floor(Date.now()/1000),scope={tenant:"alpha",repository:"daily"};
 const newSecret="fixture-new-transport-secret-0123456789";
 assert.equal((await old.call("config","POST","old")).status,200);
 const env={BACKUP_REGISTRY:fresh.env.DB,BACKUP_BUCKET:fresh.env.MEDIA_BUCKET};
 const call=(secret:string,method="GET",body?:string)=>registryOnly.fetch(new Request("https://fixture.test/v1/backup-repositories/alpha/daily/config",{method,body,headers:{authorization:"Basic "+Buffer.from("alpha:"+secret).toString("base64")}}),env);
 assert.equal((await call(a)).status,401);
 assert.equal((await call(newSecret,"POST","new")).status,401);
 // Synthetic fixture only, not a migration or authorization to provision.
 await adoptGrant(fresh.env.DB,{...scope,transportSha256:sha(newSecret),maxBytes:64,maxObjects:4,maxObjectBytes:32,maxRequestsPerMinute:120,maxRequestsPerDay:5000,expiresAt:now+600},{approvalId:"fixture-only",now});
 assert.equal((await call(a)).status,401);
 assert.equal((await call(newSecret)).status,404);
 assert.equal((await call(newSecret,"POST","new")).status,200);
 assert.equal(await(await call(newSecret)).text(),"new");
 assert.equal(await(await old.call("config")).text(),"old");
 assert.equal((await old.call("config","GET",undefined,{secret:newSecret})).status,401);
 await transitionGrant(fresh.env.DB,scope,1,{kind:"revoke"},{approvalId:"fixture-revoke",now});
 assert.equal((await call(newSecret)).status,401);
 assert.equal((await old.call("config")).status,200);
 assert.equal(fresh.objects.size,1);assert.equal(old.objects.size,1);
 assert.equal((await registryOnly.fetch(new Request("https://fixture.test/v1/media/alpha/object"),env)).status,404);
 }finally{old.close();fresh.close();}
});
