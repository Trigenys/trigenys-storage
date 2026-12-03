import type { DatabaseBinding } from "./worker.ts";

// Only the planned Virtual Learn pilot is represented. Extend with reviewed
// server-owned scopes and separate bindings, never a caller-selected grant.
const tenant="virtual-learn",repository="authority";
const path="/v1/internal/backup-grants/"+tenant+"/"+repository;
const headers={"content-type":"application/json","cache-control":"private, no-store","x-content-type-options":"nosniff"};
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers});
type Row={
 version:number;state:"active"|"revoked";expiresAt:number;maxBytes:number;maxObjects:number;
 maxObjectBytes:number;maxRequestsPerMinute:number;maxRequestsPerDay:number;
 usedBytes:number;usedObjects:number;
};
const uint=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
const positive=(n:unknown):n is number=>uint(n)&&n>0;

/** Private named entrypoint handler only. Not a public Worker fetch route.
 * An authorized binding is necessary. No provider or transport secret read.
 * A registry row is not evidence that it controls the live Restic route.
 * authorityEnabled may only be true after separately qualified cutover. */
export async function backupGrantObservation(request:Request,db:DatabaseBinding,authorityEnabled:boolean,now=Math.floor(Date.now()/1000)):Promise<Response>{
 const u=new URL(request.url);
 if(request.method!=="GET"||u.hostname!=="storage.internal"||u.pathname!==path||u.search||request.headers.has("origin")||request.headers.has("authorization")||request.body!==null)
  return response({error:"NOT_FOUND"},404);
 if(!positive(now))return response({error:"OBSERVATION_UNAVAILABLE"},503);
 const base={schema:1,tenant,repository,observedAt:now};
 if(authorityEnabled!==true)return response({...base,version:null,state:"unknown"});
 try{
  // One statement gives a consistent snapshot of policy and quota reservations.
  const row=await db.prepare(`SELECT version,state,expires_at AS expiresAt,max_bytes AS maxBytes,max_objects AS maxObjects,
    max_object_bytes AS maxObjectBytes,max_requests_minute AS maxRequestsPerMinute,max_requests_day AS maxRequestsPerDay,
    (SELECT coalesce(sum(size_bytes),0) FROM backup_object WHERE tenant=g.tenant AND repository=g.repository AND state<>'deleted') AS usedBytes,
    (SELECT count(*) FROM backup_object WHERE tenant=g.tenant AND repository=g.repository AND state<>'deleted') AS usedObjects
    FROM backup_grant g WHERE tenant=? AND repository=?`).bind(tenant,repository).first<Row>();
  if(!row)return response({...base,version:null,state:"unknown"});
  if(!positive(row.version)||!positive(row.expiresAt)||!positive(row.maxBytes)||!positive(row.maxObjects)||!positive(row.maxObjectBytes)||
     !positive(row.maxRequestsPerMinute)||!positive(row.maxRequestsPerDay)||!uint(row.usedBytes)||!uint(row.usedObjects)||
     !["active","revoked"].includes(row.state))return response({error:"OBSERVATION_UNAVAILABLE"},503);
  // Explicit field projection, including no transport verifier or approval ID.
  return response({...base,version:row.version,state:row.state==="revoked"?"revoked":row.expiresAt<=now?"expired":"active",
    expiresAt:row.expiresAt,mode:"append-only",maxBytes:row.maxBytes,maxObjects:row.maxObjects,maxObjectBytes:row.maxObjectBytes,
    maxRequestsPerMinute:row.maxRequestsPerMinute,maxRequestsPerDay:row.maxRequestsPerDay,usedBytes:row.usedBytes,usedObjects:row.usedObjects});
 }catch{return response({error:"OBSERVATION_UNAVAILABLE"},503);}
}
