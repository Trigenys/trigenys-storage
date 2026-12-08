import type { DatabaseBinding } from "./worker.ts";

// Internal candidate persistence, not an authorization or legal policy service.
// No public route, object mutation, credential or removal capability. An approval
// reference records provenance; its authenticity is NOT verified by this module.
type Scope={app:string;organizationId:string;establishmentId:string;documentId:string;generation:string};
type Change={action:"hold"|"release_hold";holdId:string}|{action:"retain_until";retentionUntilMs:number};
type Decision={requestId:string;approvalRef:string;expectedRevision:number;change:Change};
type Event={app:string;organization_id:string;establishment_id:string;document_id:string;generation:string;revision:number;
 request_id:string;action:string;hold_id:string|null;retention_until_ms:number|null;approval_ref:string};
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isUuid=(v:unknown):v is string=>typeof v==="string"&&uuid.test(v);
const uint=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
function identity(s:Scope):[string,string,string,string,string]{
 if(!s||typeof s.app!=="string"||!/^[a-z][a-z0-9-]{1,39}$/.test(s.app)||
 ![s.organizationId,s.establishmentId,s.documentId].every(isUuid)||
 typeof s.generation!=="string"||!/^[a-f0-9]{32}$/.test(s.generation))throw Error("PROTECTION_SCOPE_INVALID");
 return [s.app,s.organizationId,s.establishmentId,s.documentId,s.generation];
}
export async function observePrivateProtection(db:DatabaseBinding,s:Scope){
 const keys=identity(s);
 const row=await db.prepare(`SELECT
  coalesce((SELECT max(revision) FROM private_document_protection_event WHERE generation=g.generation),0) AS revision,
  (SELECT count(*) FROM private_document_protection_event h WHERE h.generation=g.generation AND h.action='hold'
    AND NOT EXISTS(SELECT 1 FROM private_document_protection_event r WHERE r.generation=h.generation AND r.hold_id=h.hold_id AND r.action='release_hold')) AS activeHolds,
  (SELECT max(retention_until_ms) FROM private_document_protection_event WHERE generation=g.generation) AS retentionFloorMs
  FROM private_document_generation g WHERE (app,organization_id,establishment_id,document_id,generation)=(?,?,?,?,?)`)
 .bind(...keys).first<{revision:number;activeHolds:number;retentionFloorMs:number|null}>();
 return row?{...row,policyApproved:false,protectionState:row.activeHolds>0?"held":"unknown",removalAuthorized:false}:null;
}
export async function recordPrivateProtection(db:DatabaseBinding,s:Scope,d:Decision){
 const keys=identity(s);
 if(!d||!isUuid(d.requestId)||!isUuid(d.approvalRef)||!uint(d.expectedRevision)||
 d.expectedRevision>=Number.MAX_SAFE_INTEGER||!d.change)throw Error("PROTECTION_DECISION_INVALID");
 const change=d.change;
 let holdId:string|null=null,until:number|null=null;
 if(change.action==="hold"||change.action==="release_hold"){
  if(!isUuid(change.holdId))throw Error("PROTECTION_HOLD_INVALID");
  holdId=change.holdId;
 }else if(change.action==="retain_until"){
  if(!uint(change.retentionUntilMs)||change.retentionUntilMs===0)throw Error("PROTECTION_RETENTION_INVALID");
  until=change.retentionUntilMs;
 }else throw Error("PROTECTION_ACTION_INVALID");
 const revision=d.expectedRevision+1;
 const result=await db.prepare(`INSERT INTO private_document_protection_event
  (app,organization_id,establishment_id,document_id,generation,revision,request_id,action,hold_id,retention_until_ms,approval_ref)
  SELECT g.app,g.organization_id,g.establishment_id,g.document_id,g.generation,?,?,?,?,?,?
  FROM private_document_generation g WHERE (g.app,g.organization_id,g.establishment_id,g.document_id,g.generation)=(?,?,?,?,?)
  AND coalesce((SELECT max(revision) FROM private_document_protection_event WHERE generation=g.generation),0)=?
  AND NOT EXISTS(SELECT 1 FROM private_document_protection_event WHERE request_id=?)`)
 .bind(revision,d.requestId,change.action,holdId,until,d.approvalRef,...keys,d.expectedRevision,d.requestId).run();
 if(result.meta?.changes===1)return {revision,replay:false,removalAuthorized:false};
 if(result.meta?.changes!==0)throw Error("PROTECTION_WRITE_UNCONFIRMED");
 // Retry returns only the original decision, never fresh authority. Query is
 // scoped; an unrelated request ID is not a disclosure channel.
 const e=await db.prepare(`SELECT * FROM private_document_protection_event
  WHERE (app,organization_id,establishment_id,document_id,generation)=(?,?,?,?,?) AND request_id=?`)
 .bind(...keys,d.requestId).first<Event>();
 if(e&&e.revision===revision&&e.action===change.action&&e.hold_id===holdId&&e.retention_until_ms===until&&e.approval_ref===d.approvalRef)
  return {revision,replay:true,removalAuthorized:false};
 throw Error("PROTECTION_CONFLICT");
}
