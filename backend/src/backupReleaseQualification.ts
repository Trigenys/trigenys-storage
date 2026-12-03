// Qualification only. Cloudflare version metadata does not reveal secret values.
// These proofs must come from a trusted release operator, not HTTP callers.
// Never treat an UNKNOWN historical binding as absent.
export type VersionProof = {
 versionId:string;
 authorization:"registry"|"legacy-expired"|"legacy-absent"|"unknown";
 // Exact scope proof; legacy-expired requires a verified historical expiry.
 tenant:string;repository:string;
 expiresAt?:number;
};
export type ReleaseProof = {
 tenant:string;repository:string;
 observedAt:number;
 eligibleVersionIds:string[];
 versions:VersionProof[];
 activeVersionIds:string[];
 candidateVersionId:string;
 inventoryComplete:boolean;
 primaryRegistryQualified:boolean;
 historicalTrafficDrained:boolean;
 // Separate provider control: CI alone cannot prohibit dashboard/API rollback.
 providerRollbackRestricted:boolean;
};
export type ReleaseDecision={ready:boolean;blockers:string[]};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const id=/^[a-z][a-z0-9-]{1,39}$/;
const integer=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
const unique=(values:unknown):values is string[]=>Array.isArray(values)&&values.length>0&&values.every(v=>typeof v==="string"&&uuid.test(v))&&new Set(values).size===values.length;
/** A positive result is evidence readiness only, not an execution permission.
 * If a historic legacy verifier is still valid, no amount of new-version
 * testing can make that historic deployment safe to restore. */
export function qualifyRelease(p:ReleaseProof,now:number):ReleaseDecision{
 const blockers:string[]=[];
 if(!p||!integer(now)||!integer(p.observedAt)||p.observedAt>now||now-p.observedAt>300||
    typeof p.tenant!=="string"||typeof p.repository!=="string"||!id.test(p.tenant)||!id.test(p.repository))
  return {ready:false,blockers:["RELEASE_EVIDENCE_INVALID"]};
 if(p.inventoryComplete!==true||!unique(p.eligibleVersionIds)||!Array.isArray(p.versions)||
    p.versions.length!==p.eligibleVersionIds.length||!unique(p.activeVersionIds)||
    p.eligibleVersionIds.length>100||p.activeVersionIds.length!==1||
    !p.eligibleVersionIds.includes(p.candidateVersionId)||
    !p.activeVersionIds.every(v=>p.eligibleVersionIds.includes(v)))
  return {ready:false,blockers:["VERSION_INVENTORY_INCOMPLETE"]};
 const proofs=new Map<string,VersionProof>();
 for(const v of p.versions){
  if(!v||typeof v.versionId!=="string"||!p.eligibleVersionIds.includes(v.versionId)||proofs.has(v.versionId)||
     v.tenant!==p.tenant||v.repository!==p.repository||
     !["registry","legacy-expired","legacy-absent","unknown"].includes(v.authorization))
   return {ready:false,blockers:["VERSION_PROOF_INVALID"]};
  proofs.set(v.versionId,v);
 }
 if(proofs.get(p.candidateVersionId)?.authorization!=="registry"||
    p.activeVersionIds[0]!==p.candidateVersionId)
  blockers.push("REGISTRY_NOT_SOLE_ACTIVE_VERSION");
 if(p.versions.some(v=>v.authorization==="unknown"||v.authorization==="legacy-expired"&&
    (!integer(v.expiresAt)||v.expiresAt>p.observedAt)))blockers.push("HISTORICAL_LEGACY_AUTHORITY_UNRESOLVED");
 if(p.primaryRegistryQualified!==true)blockers.push("PRIMARY_REGISTRY_UNQUALIFIED");
 if(p.historicalTrafficDrained!==true)blockers.push("HISTORICAL_TRAFFIC_NOT_DRAINED");
 if(p.providerRollbackRestricted!==true)blockers.push("PROVIDER_ROLLBACK_NOT_RESTRICTED");
 return {ready:blockers.length===0,blockers};
}
