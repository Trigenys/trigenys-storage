import assert from "node:assert/strict";
import {test} from "node:test";
import {qualifyRelease,historicalMetadataEvidence,type ReleaseProof} from "../src/backupReleaseQualification.ts";
const now=1800000000;
const old="00000000-0000-4000-8000-000000000001",next="00000000-0000-4000-8000-000000000002";
const scope={tenant:"virtual-learn",repository:"authority"};
const fixture=():ReleaseProof=>({...scope,observedAt:now,eligibleVersionIds:[old,next],activeVersionIds:[next],candidateVersionId:next,inventoryComplete:true,primaryRegistryQualified:true,historicalTrafficDrained:true,providerRollbackRestricted:true,versions:[{...scope,versionId:old,authorization:"legacy-expired",expiresAt:now-1},{...scope,versionId:next,authorization:"registry"}]});
test("all exact historical proofs and sole active registry version required",()=>{
 assert.deepEqual(qualifyRelease(fixture(),now),{ready:true,blockers:[]});
 const p=fixture();p.versions[0].authorization="unknown";
 assert.deepEqual(qualifyRelease(p,now).blockers,["HISTORICAL_LEGACY_AUTHORITY_UNRESOLVED"]);
 p.versions[0].authorization="legacy-expired";p.versions[0].expiresAt=now+1;
 assert.equal(qualifyRelease(p,now).ready,false);
});
test("unknown, partial and duplicate version inventory never authorizes cutover",()=>{
 for(const mutate of [(p:ReleaseProof)=>p.inventoryComplete=false,(p:ReleaseProof)=>p.versions.pop(),(p:ReleaseProof)=>p.eligibleVersionIds.push(old),(p:ReleaseProof)=>p.versions[1].versionId=old,(p:ReleaseProof)=>p.versions[0].tenant="insight",(p:ReleaseProof)=>p.observedAt=now-301,(p:ReleaseProof)=>p.activeVersionIds=[old,next]]){
  const p=fixture();mutate(p);assert.equal(qualifyRelease(p,now).ready,false);
 }
});
test("provider permission and traffic drainage are independent of green CI",()=>{
 for(const field of ["primaryRegistryQualified","historicalTrafficDrained","providerRollbackRestricted"] as const){
  const p=fixture();p[field]=false;assert.equal(qualifyRelease(p,now).ready,false);
 }
 const p=fixture();p.activeVersionIds=[old];
 assert.equal(qualifyRelease(p,now).ready,false);
});

test("provider metadata never proves legacy grant absence or expiry",()=>{
 for(const [bindings,metadata] of [
  [[{name:"BACKUP_REPOSITORIES_JSON",type:"secret_text"}],"bindings-present"],
  [[],"bindings-not-listed"],[null,"unknown"],[[{name:"x"}],"unknown"]
 ] as const){
  const r=historicalMetadataEvidence(old,scope.tenant,scope.repository,bindings);
  assert.equal(r.metadata,metadata);
  assert.equal(r.proof.authorization,"unknown");
  const p=fixture();p.versions[0]=r.proof;
  assert.equal(qualifyRelease(p,now).ready,false);
 }
});
