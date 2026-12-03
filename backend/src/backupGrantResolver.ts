import type { DatabaseBinding } from "./worker.ts";
import { validGrant, type Grant } from "./backupRepositories.ts";
import { adoptGrant } from "./backupGrantLifecycle.ts";

type Scope={tenant:string;repository:string};
type StoredGrant=Grant & {state:"active"|"revoked";version:number;expiresAt:number};
const id=/^[a-z][a-z0-9-]{1,39}$/;
const validScope=(s:Scope)=>typeof s?.tenant==="string"&&typeof s?.repository==="string"&&id.test(s.tenant)&&id.test(s.repository);
const key=(s:Scope)=>s.tenant+"/"+s.repository;
type Inventory=Map<string,Grant>;

/** Parse a complete authoritative legacy inventory, not provider metadata.
 * Refuse malformed entries and duplicate verifiers, including expired grants.
 * Never return the inventory to an untrusted caller or log its contents. */
function inventory(raw:string):Inventory{
 const m:unknown=JSON.parse(raw);
 if(!m||typeof m!=="object"||Array.isArray(m))throw Error("GRANT_INVENTORY_INVALID");
 const result:Inventory=new Map(),seen=new Set<string>();
 for(const [tenant,value] of Object.entries(m)){
  if(!id.test(tenant)||!value||typeof value!=="object"||Array.isArray(value))throw Error("GRANT_INVENTORY_INVALID");
  const repos=(value as {backupRepositories?:unknown}).backupRepositories;
  if(!repos||typeof repos!=="object"||Array.isArray(repos))throw Error("GRANT_INVENTORY_INVALID");
  for(const [repository,g] of Object.entries(repos)){
   if(!id.test(repository)||!validGrant(g)||seen.has(g.transportSecretSha256))throw Error("GRANT_INVENTORY_INVALID");
   seen.add(g.transportSecretSha256);result.set(key({tenant,repository}),g);
  }
 }
 return result;
}

/** Internal-only adoption; no request route or provider mutation. The exact
 * legacy grant must still be authorized; expired grants require separately
 * approved reauthorization, not silent revival during migration. */
export async function adoptExistingGrant(db:DatabaseBinding,rawInventory:string,s:Scope,approval:{approvalId:string;now:number}){
 if(!validScope(s))throw Error("GRANT_SCOPE_INVALID");
 const g=inventory(rawInventory).get(key(s));
 if(!g||g.mode!=="append-only"||g.expiresAt===undefined||g.expiresAt<=approval.now)
  throw Error("GRANT_ADOPTION_NOT_ELIGIBLE");
 return adoptGrant(db,{...s,transportSha256:g.transportSecretSha256,maxBytes:g.maxBytes,
  maxObjects:g.maxObjects,maxObjectBytes:g.maxObjectBytes,
  maxRequestsPerMinute:g.maxRequestsPerMinute??120,maxRequestsPerDay:g.maxRequestsPerDay??5000,
  expiresAt:g.expiresAt},approval);
}

/** Candidate resolver, intentionally not wired to Restic yet.
 * Every registry row is authoritative, including revoked/expired rows.
 * A server-declared managed scope with a missing row fails closed.
 * Any D1 error or malformed inventory fails closed, never legacy fallback.
 * Legacy-to-registry credential uniqueness is checked both ways.
 * Requires migration/cutover and rollback review before production use. */
export async function resolveCandidateGrant(db:DatabaseBinding,rawInventory:string,
 managedScopes:ReadonlySet<string>,s:Scope,now:number):Promise<Grant|null>{
 try{
  if(!validScope(s)||!Number.isSafeInteger(now)||now<=0)return null;
  const legacy=inventory(rawInventory);
  const row=await db.prepare("SELECT transport_sha256 AS transportSecretSha256,max_bytes AS maxBytes,max_objects AS maxObjects,max_object_bytes AS maxObjectBytes,max_requests_minute AS maxRequestsPerMinute,max_requests_day AS maxRequestsPerDay,expires_at AS expiresAt,'append-only' AS mode,state,version FROM backup_grant WHERE tenant=? AND repository=?").bind(s.tenant,s.repository).first<StoredGrant>();
  if(row){
   if(!validGrant(row)||row.state!=="active"||!Number.isSafeInteger(row.version)||row.version<1||row.expiresAt<=now)return null;
   for(const [scope,g] of legacy)if(scope!==key(s)&&g.transportSecretSha256===row.transportSecretSha256)return null;
   const {state:_state,version:_version,...grant}=row;
   return grant;
  }
  if(managedScopes.has(key(s)))return null;
  const grant=legacy.get(key(s));
  if(!grant||(grant.expiresAt!==undefined&&grant.expiresAt<=now))return null;
  if(s.tenant.startsWith("backup-canary-")&&(grant.expiresAt===undefined||grant.expiresAt>now+3600||grant.maxBytes>8*1024*1024||grant.maxObjects>128||grant.mode!=="append-only"))return null;
  const conflict=await db.prepare("SELECT 1 AS conflict FROM backup_grant WHERE transport_sha256=?").bind(grant.transportSecretSha256).first();
  return conflict?null:grant;
 }catch{return null;}
}
