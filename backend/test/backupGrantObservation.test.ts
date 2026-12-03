import assert from "node:assert/strict";
import {test} from "node:test";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import type {DatabaseBinding} from "../src/worker.ts";
import worker from "../src/worker.ts";
import {adoptGrant,transitionGrant} from "../src/backupGrantLifecycle.ts";
import {backupGrantObservation as observe} from "../src/backupGrantObservation.ts";
const now=1800000000,scope={tenant:"virtual-learn",repository:"authority"};
const url="https://storage.internal/v1/internal/backup-grants/virtual-learn/authority";
function setup(){
 const sqlite=new DatabaseSync(":memory:");
 for(const migration of ["0006_backup_repository.sql","0007_backup_grant_lifecycle.sql"])
  sqlite.exec(readFileSync(new URL("../migrations/"+migration,import.meta.url),"utf8"));
 const db:DatabaseBinding={prepare(sql){let args:unknown[]=[];const stmt={bind(...v:unknown[]){args=v;return stmt;},
  async first<T>(){return (sqlite.prepare(sql).get(...args as string[])??null) as T|null;},
  async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args as string[]).changes)}};}};return stmt;}};
 return {db,sqlite};
}
const grant={...scope,transportSha256:"a".repeat(64),maxBytes:64*1024**2,maxObjects:256,maxObjectBytes:8*1024**2,maxRequestsPerMinute:120,maxRequestsPerDay:5000,expiresAt:now+1000};
const request=()=>new Request(url);
test("unqualified authority does not query D1 or claim active access",async()=>{
 const db:DatabaseBinding={prepare(){throw Error("must not query");}};
 const r=await observe(request(),db,false,now);
 assert.deepEqual(await r.json(),{schema:1,...scope,observedAt:now,version:null,state:"unknown"});
 assert.equal(r.headers.get("cache-control"),"private, no-store");
});
test("redacted receipt atomically counts pending, ready and deleting but not deleted or other scope",async()=>{
 const {db,sqlite}=setup();try{
 await adoptGrant(db,grant,{approvalId:"fixture-adopt",now});
 const insert=sqlite.prepare("INSERT INTO backup_object(tenant,repository,kind,name,object_key,sha256,size_bytes,state) VALUES(?,?,'data',?,?,?,?,?)");
 for(const [i,state] of ["pending","ready","deleting","deleted"].entries())
  insert.run(scope.tenant,scope.repository,"object"+i,"key"+i,"b".repeat(64),10,state);
 insert.run("insight","postgres17","foreign","foreign-key","c".repeat(64),500,"ready");
 const r=await observe(request(),db,true,now);
 const j=await r.json();assert.deepEqual(j,{schema:1,...scope,observedAt:now,version:1,state:"active",expiresAt:now+1000,mode:"append-only",maxBytes:grant.maxBytes,maxObjects:256,maxObjectBytes:grant.maxObjectBytes,maxRequestsPerMinute:120,maxRequestsPerDay:5000,usedBytes:30,usedObjects:3});
 assert.ok(!JSON.stringify(j).includes(grant.transportSha256));
 assert.equal((await(await observe(request(),db,true,now+1000)).json()).state,"expired");
 await transitionGrant(db,scope,1,{kind:"revoke"},{approvalId:"fixture-revoke",now});
 assert.equal((await(await observe(request(),db,true,now)).json()).state,"revoked");
 }finally{sqlite.close();}
});
test("unknown scope, mutation, browser, credentials and query parameters denied before D1",async()=>{
 const db:DatabaseBinding={prepare(){throw Error("must not query");}};
 for(const req of [new Request(url,{method:"POST",body:"{}"}),new Request(url+"?tenant=insight"),new Request(url.replace("virtual-learn","insight")),new Request(url.replace("storage.internal","public.test")),new Request(url,{headers:{origin:"https://browser.test"}}),new Request(url,{headers:{authorization:"Bearer fixture"}})])
  assert.equal((await observe(req,db,true,now)).status,404);
});
test("missing row and D1 failure never imply active; default public worker does not expose observation",async()=>{
 const {db,sqlite}=setup();try{
 assert.equal((await(await observe(request(),db,true,now)).json()).state,"unknown");
 const broken:DatabaseBinding={prepare(){throw Error("secret provider output");}};
 const r=await observe(request(),broken,true,now);assert.equal(r.status,503);assert.deepEqual(await r.json(),{error:"OBSERVATION_UNAVAILABLE"});
 const publicResponse=await worker.fetch(request(),{DB:broken,MEDIA_BUCKET:{async get(){return null},async put(){throw Error("no put")},async delete(){throw Error("no delete")}}});
 assert.equal(publicResponse.status,404);
 }finally{sqlite.close();}
});
