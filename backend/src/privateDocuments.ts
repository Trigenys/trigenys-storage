import type { Env } from "./worker.ts";
import { admitPrivateWrite, settlePrivateWrite } from "./privateDocumentWriteAdmission.ts";

const MAX=8*1024*1024;
const UUID="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const PATH=new RegExp("^/v1/private-documents/([a-z][a-z0-9-]{1,39})/("+UUID+")/("+UUID+")/("+UUID+")(?:/(status|revoke))?$");
const HEX=/^[a-f0-9]{64}$/;
type Scope=[string,string,string,string];
type Row={object_key:string;sha256:string;size_bytes:number;state:"pending"|"ready"|"revoked"};
type Credential={secret:string;maxBytes:number};
type Deps={equalSecrets:(a:string,b:string)=>Promise<boolean>};
const privateHeaders={"cache-control":"private, no-store","x-content-type-options":"nosniff","cross-origin-resource-policy":"same-origin"};
function json(body:unknown,status=200):Response{
 return new Response(JSON.stringify(body),{status,headers:{...privateHeaders,"content-type":"application/json; charset=utf-8"}});
}
function fail(error:string,status:number){return json({error},status);}

// Separate credentials, never the legacy media key. Exactly one registered org
// per credential. School-level and user-level permissions belong to trusted app.
async function credential(env:Env,app:string,org:string,provided:string,deps:Deps):Promise<Credential|null>{
 if(provided.length<32||provided.length>512)return null;
 try{
  const raw:unknown=JSON.parse(env.PRIVATE_DOCUMENT_SCOPES_JSON??"{}");
  if(!raw||typeof raw!=="object"||Array.isArray(raw))return null;
  const map=raw as Record<string,unknown>, key=app+":"+org;
  if(!Object.hasOwn(map,key))return null;
  const selected=map[key] as Partial<Credential>|null;
  if(!selected||typeof selected.secret!=="string"||selected.secret.length<32||selected.secret.length>512||
    !Number.isSafeInteger(selected.maxBytes)||selected.maxBytes!<1||selected.maxBytes!>MAX)return null;
  // Refuse misconfiguration that reuses a document credential across organizations.
  if(Object.entries(map).some(([k,v])=>k!==key&&v&&typeof v==="object"&&(v as Partial<Credential>).secret===selected.secret))return null;
  return await deps.equalSecrets(provided,selected.secret)?selected as Credential:null;
 }catch{return null;}
}
async function bounded(stream:ReadableStream|null,limit:number):Promise<ArrayBuffer|null>{
 if(!stream)return null;
 const reader=stream.getReader();
 const chunks:Uint8Array[]=[];let size=0;
 try{
  for(;;){
   const next=await reader.read();if(next.done)break;
   if(!(next.value instanceof Uint8Array))return null;
   size+=next.value.byteLength;
   if(size>limit){await reader.cancel().catch(()=>{});return null;}
   chunks.push(next.value);
  }
 }catch{return null;}finally{reader.releaseLock();}
 if(!size)return null;
 const bytes=new Uint8Array(size);let off=0;
 for(const chunk of chunks){bytes.set(chunk,off);off+=chunk.byteLength;}
 return bytes.buffer;
}
async function hash(bytes:ArrayBuffer){return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");}
// Cheap envelope checks only. Generated PDFs from reviewed renderers, NOT a
// parser, sanitizer, malware scanner or authorization for browser uploads.
function pdfEnvelope(bytes:ArrayBuffer):boolean{
 const b=new Uint8Array(bytes);
 const head=new TextDecoder().decode(b.slice(0,9));
 const tail=new TextDecoder().decode(b.slice(-1024));
 return /^%PDF-[12]\.[0-9](?:\r|\n)/.test(head)&&/%%EOF[\r\n\t ]*$/.test(tail);
}
const lookup=(env:Env,s:Scope)=>env.DB.prepare("SELECT object_key,sha256,size_bytes,state FROM private_document WHERE app=? AND organization_id=? AND establishment_id=? AND id=?").bind(...s).first<Row>();
function key(s:Scope){return "private-documents/v1/"+s.join("/")+".pdf";}
function publicRecord(s:Scope,row:Row){return {id:s[3],state:row.state,sha256:row.sha256,sizeBytes:row.size_bytes,contentType:"application/pdf"};}
async function verifiedBytes(env:Env,s:Scope,row:Row):Promise<ArrayBuffer|null>{
 if(row.object_key!==key(s)||!HEX.test(row.sha256)||!Number.isSafeInteger(row.size_bytes)||row.size_bytes<1||row.size_bytes>MAX)return null;
 const object=await env.MEDIA_BUCKET.get(row.object_key);
 if(!object)return null;
 if(object.size!==row.size_bytes){await object.body.cancel().catch(()=>{});return null;}
 const bytes=await bounded(object.body,row.size_bytes);
 if(!bytes||bytes.byteLength!==row.size_bytes||await hash(bytes)!==row.sha256)return null;
 return bytes;
}
export async function privateDocuments(request:Request,env:Env,deps:Deps):Promise<Response>{
 const url=new URL(request.url), match=PATH.exec(url.pathname);
 if(!match||url.search)return fail("NOT_FOUND",404);
 const s:Scope=[match[1],match[2],match[3],match[4]],action=match[5];
 if(env.PRIVATE_DOCUMENTS_ENABLED!=="true")return fail("NOT_FOUND",404);
 // No CORS, no browser bearer tokens, no tenant/role claim supplied as authority.
 if(request.headers.has("origin"))return fail("FORBIDDEN",403);
 const auth=await credential(env,s[0],s[1],request.headers.get("x-document-secret")??"",deps);
 if(!auth)return fail("NOT_FOUND",404);
 try{
  if(request.method==="PUT"&&!action){
   if(request.headers.get("content-type")!=="application/pdf")return fail("UNSUPPORTED_MEDIA_TYPE",415);
   const expected=request.headers.get("x-content-sha256")??"";
   if(!HEX.test(expected))return fail("INVALID_CHECKSUM",400);
   const declared=request.headers.get("content-length");
   if(declared!==null&&(!/^[0-9]+$/.test(declared)||Number(declared)>auth.maxBytes))return fail("REQUEST_TOO_LARGE",413);
   const bytes=await bounded(request.body,auth.maxBytes);
   if(!bytes)return fail("INVALID_SIZE",413);
   if(!pdfEnvelope(bytes))return fail("INVALID_PDF_ENVELOPE",415);
   if(await hash(bytes)!==expected)return fail("CHECKSUM_MISMATCH",422);
   // INSERT owns stable identity before object upload; changed retries conflict.
   await env.DB.prepare("INSERT OR IGNORE INTO private_document(app,organization_id,establishment_id,id,object_key,sha256,size_bytes,state) VALUES(?,?,?,?,?,?,?,'pending')").bind(...s,key(s),expected,bytes.byteLength).run();
   const row=await lookup(env,s);
   if(!row||row.object_key!==key(s)||row.sha256!==expected||row.size_bytes!==bytes.byteLength||row.state==="revoked")return fail("DOCUMENT_CONFLICT",409);
   if(row.state==="pending"){
    // Atomic create-if-absent. No overwrite even on simultaneous retry; on
    // ambiguous failure retain pending metadata and reconcile identical bytes.
    // Opt-in candidate: D1 serializes pending-state admission with revoke.
    // Do not infer closed admission for legacy/mixed-version writers.
    const fenced=env.PRIVATE_DOCUMENT_GC_ADMISSION_ENABLED==="true";
    const attempt=fenced?await admitPrivateWrite(env.DB,s):null;
    if(fenced&&attempt===null)return fail("DOCUMENT_CONFLICT",409);
    await env.MEDIA_BUCKET.put(row.object_key,bytes,{
     onlyIf:{etagDoesNotMatch:"*"},sha256:expected,httpMetadata:{contentType:"application/pdf"}
    });
    if(attempt!==null)await settlePrivateWrite(env.DB,s,attempt);
   }
   if(!await verifiedBytes(env,s,row))return fail("OBJECT_INTEGRITY_UNAVAILABLE",503);
   await env.DB.prepare("UPDATE private_document SET state='ready',ready_at=datetime('now') WHERE app=? AND organization_id=? AND establishment_id=? AND id=? AND state='pending'").bind(...s).run();
   const final=await lookup(env,s);
   if(!final||final.state!=="ready"||final.sha256!==expected)return fail("DOCUMENT_CONFLICT",409);
   return json(publicRecord(s,final),200);
  }
  if(request.method==="GET"&&action==="status"){
   const row=await lookup(env,s);return row?json(publicRecord(s,row)):fail("NOT_FOUND",404);
  }
  if(request.method==="GET"&&!action){
   const row=await lookup(env,s);
   if(!row||row.state!=="ready")return fail("NOT_FOUND",404);
   const bytes=await verifiedBytes(env,s,row);
   if(!bytes)return fail("OBJECT_INTEGRITY_UNAVAILABLE",503);
   // Recheck after I/O to narrow revoke/read races. Already delivered bytes
   // cannot be revoked. This is not a linearizable download/revoke promise.
   const current=await lookup(env,s);
   if(!current||current.state!=="ready"||current.sha256!==row.sha256)return fail("NOT_FOUND",404);
   return new Response(bytes,{headers:{...privateHeaders,"content-type":"application/pdf","content-disposition":'attachment; filename="document.pdf"',"content-length":String(bytes.byteLength)}});
  }
  if(request.method==="POST"&&action==="revoke"){
   const row=await lookup(env,s);
   if(!row)return fail("NOT_FOUND",404);
   await env.DB.prepare("UPDATE private_document SET state='revoked',revoked_at=datetime('now') WHERE app=? AND organization_id=? AND establishment_id=? AND id=? AND state IN ('pending','ready')").bind(...s).run();
   const final=await lookup(env,s);
   return final?.state==="revoked"?json(publicRecord(s,final)):fail("STORAGE_UNAVAILABLE",503);
  }
  return fail("NOT_FOUND",404);
 }catch{return fail("STORAGE_UNAVAILABLE",503);}
}
