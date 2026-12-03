import type { DatabaseBinding } from "./worker.ts";

/** Internal persistence primitives, NOT an authentication or approval mechanism.
 * No public route or Restic grant resolver uses these yet. The future trusted
 * controller must authorize caller, exact scope and approval before invocation.
 * The caller cannot provide SQL or a credential to renew/revoke. */
type Scope = {tenant:string;repository:string};
type Approval = {approvalId:string;now:number};
type InitialGrant = Scope & {
 transportSha256:string;maxBytes:number;maxObjects:number;maxObjectBytes:number;
 maxRequestsPerMinute:number;maxRequestsPerDay:number;expiresAt:number;
};
export type GrantReceipt = Scope & {
 version:number;state:"active"|"expired"|"revoked";expiresAt:number;
 mode:"append-only";maxBytes:number;maxObjects:number;maxObjectBytes:number;
 maxRequestsPerMinute:number;maxRequestsPerDay:number;
};
const id=/^[a-z][a-z0-9-]{1,39}$/;
const integer=(n:number,min:number,max:number)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
function scope(s:Scope){
 if(!s||typeof s.tenant!=="string"||typeof s.repository!=="string"||!id.test(s.tenant)||!id.test(s.repository)||s.tenant.startsWith("backup-canary-"))
  throw Error("GRANT_SCOPE_INVALID");
}
function approval(a:Approval){
 if(!a||!integer(a.now,1,Number.MAX_SAFE_INTEGER-2592000)||
    typeof a.approvalId!=="string"||!/^[A-Za-z0-9._:-]{1,128}$/.test(a.approvalId))throw Error("GRANT_APPROVAL_INVALID");
}
function expiry(expiresAt:number,now:number){
 if(!integer(expiresAt,now+1,now+2592000))throw Error("GRANT_EXPIRY_INVALID");
}
export async function observeGrant(db:DatabaseBinding,s:Scope,now:number):Promise<GrantReceipt|null>{
 scope(s);if(!integer(now,1,Number.MAX_SAFE_INTEGER))throw Error("GRANT_TIME_INVALID");
 const r=await db.prepare("SELECT tenant,repository,version,state,expires_at AS expiresAt,max_bytes AS maxBytes,max_objects AS maxObjects,max_object_bytes AS maxObjectBytes,max_requests_minute AS maxRequestsPerMinute,max_requests_day AS maxRequestsPerDay FROM backup_grant WHERE tenant=? AND repository=?").bind(s.tenant,s.repository).first<Omit<GrantReceipt,"mode">>();
 return r?{...r,mode:"append-only",state:r.state==="active"&&r.expiresAt<=now?"expired":r.state}:null;
}
/** Explicit one-time import of an already authorized credential verifier.
 * Input must originate from a verified complete legacy inventory. No secret
 * binding is reconstructed, no repository is initialized by this function. */
export async function adoptGrant(db:DatabaseBinding,g:InitialGrant,a:Approval){
 scope(g);approval(a);expiry(g.expiresAt,a.now);
 if(typeof g.transportSha256!=="string"||!/^[a-f0-9]{64}$/.test(g.transportSha256)||
 !integer(g.maxBytes,1,53687091200)||!integer(g.maxObjects,1,10000)||
 !integer(g.maxObjectBytes,1,33554432)||!integer(g.maxRequestsPerMinute,1,240)||
 !integer(g.maxRequestsPerDay,1,10000))throw Error("GRANT_POLICY_INVALID");
 const r=await db.prepare("INSERT INTO backup_grant(tenant,repository,transport_sha256,max_bytes,max_objects,max_object_bytes,max_requests_minute,max_requests_day,expires_at,state,version,changed_at,approval_id) VALUES(?,?,?,?,?,?,?,?,?,'active',1,?,?) ON CONFLICT(tenant,repository) DO NOTHING")
 .bind(g.tenant,g.repository,g.transportSha256,g.maxBytes,g.maxObjects,g.maxObjectBytes,g.maxRequestsPerMinute,g.maxRequestsPerDay,g.expiresAt,a.now,a.approvalId).run();
 if(r.meta?.changes!==1)throw Error("GRANT_CONFLICT");
 return {version:1,state:"active" as const};
}
/** CAS update preserves verifier and every quota. A replay or stale version
 * fails; audit trigger and row update share one SQLite transaction. */
export async function transitionGrant(db:DatabaseBinding,s:Scope,expectedVersion:number,change:{kind:"renew";expiresAt:number}|{kind:"revoke"},a:Approval){
 scope(s);approval(a);
 if(!integer(expectedVersion,1,Number.MAX_SAFE_INTEGER-1))throw Error("GRANT_VERSION_INVALID");
 if(!change||!["renew","revoke"].includes(change.kind))throw Error("GRANT_ACTION_INVALID");
 if(change.kind==="renew")expiry(change.expiresAt,a.now);
 const r=change.kind==="renew"
 ?await db.prepare("UPDATE backup_grant SET expires_at=?,version=version+1,changed_at=?,approval_id=? WHERE tenant=? AND repository=? AND version=? AND state='active' AND expires_at<? AND changed_at<=?")
 .bind(change.expiresAt,a.now,a.approvalId,s.tenant,s.repository,expectedVersion,change.expiresAt,a.now).run()
 :await db.prepare("UPDATE backup_grant SET state='revoked',version=version+1,changed_at=?,approval_id=? WHERE tenant=? AND repository=? AND version=? AND state='active' AND changed_at<=?")
 .bind(a.now,a.approvalId,s.tenant,s.repository,expectedVersion,a.now).run();
 if(r.meta?.changes!==1)throw Error("GRANT_CONFLICT");
 return {version:expectedVersion+1,state:change.kind==="renew"?"active":"revoked"};
}
