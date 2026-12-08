import type { DatabaseBinding } from "./worker.ts";

// Internal write-admission primitive. Only the authenticated private-document
// handler invokes it. No credential, removal, retention or public API.
// A successful R2 promise is necessary before settlement; ambiguity remains
// in_flight indefinitely until a separately reviewed reconciliation exists.
type Scope = [string,string,string,string];
export async function admitPrivateWrite(db:DatabaseBinding,s:Scope):Promise<string|null>{
 const attempt=crypto.randomUUID();
 const result=await db.prepare(`INSERT INTO private_document_write_attempt
   (app,organization_id,establishment_id,document_id,attempt_id,state)
   SELECT app,organization_id,establishment_id,id,?,'in_flight' FROM private_document
   WHERE app=? AND organization_id=? AND establishment_id=? AND id=? AND state='pending'`)
   .bind(attempt,...s).run();
 if(result.meta?.changes===0)return null;
 if(result.meta?.changes!==1)throw Error("WRITE_ADMISSION_UNCONFIRMED");
 return attempt;
}
export async function settlePrivateWrite(db:DatabaseBinding,s:Scope,attempt:string):Promise<void>{
 const result=await db.prepare(`UPDATE private_document_write_attempt SET state='settled'
   WHERE app=? AND organization_id=? AND establishment_id=? AND document_id=? AND attempt_id=? AND state='in_flight'`)
   .bind(...s,attempt).run();
 if(result.meta?.changes!==1)throw Error("WRITE_SETTLEMENT_UNCONFIRMED");
}
