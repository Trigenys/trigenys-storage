import type { Env } from "./worker.ts";

const MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_OBJECT_TTL = 691200;
const DEFAULT_SIGNED_TTL = 604800;
const MAX_TTL = 30 * 86400;
const PENDING_GRACE = 3600;
const PREFIX = "private-images/v1/";
const PURGE_LIMIT = 100;
const TENANT = "[a-z][a-z0-9-]{1,39}";
const ID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const OBJECT_PATH = new RegExp("^"+PREFIX+"("+TENANT+")/("+ID+")$");
const WRITE = new RegExp("^/v1/tenants/("+TENANT+")/objects/([A-Za-z0-9._:-]{1,128})(/signed-url)?$");
const READ = new RegExp("^/v1/private/("+TENANT+")/("+ID+")$");
const PNG = [0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a];
type Mime = "image/webp" | "image/png";
type Config = { secret?: string; auth?: unknown; maxBytes?: number; allowedContentTypes?: Mime[]; objectTtlSeconds?: number; signedUrlTtlSeconds?: number };
type Policy = { maxBytes: number; types: Mime[]; objectTtl: number; signedTtl: number };
type Deps = {
 tenantMap: Record<string,Config>;
 equalSecrets(a:string,b:string):Promise<boolean>;
 hmac(message:string,secret:string):Promise<string>;
 readLimited(request:Request,limit:number):Promise<Uint8Array|null>;
 isWebP(bytes:Uint8Array):boolean;
};
type Row = { tenant:string; idempotency_key:string; media_id:string; object_key:string; content_type:Mime; sha256:string; size_bytes:number; state:"pending"|"ready"; created_at:number; expires_at:number };
const now = () => Math.floor(Date.now()/1000);
const iso = (epoch:number) => new Date(epoch*1000).toISOString();
const headers = {"cache-control":"private, no-store","x-content-type-options":"nosniff","referrer-policy":"no-referrer"};
function json(body:unknown,status=200):Response {
 return new Response(JSON.stringify(body),{status,headers:{...headers,"content-type":"application/json; charset=utf-8"}});
}
const fail = (error:string,status:number) => json({error},status);
const mime = (value:unknown):value is Mime => value==="image/png" || value==="image/webp";
const positive = (value:unknown):value is number => typeof value==="number" && Number.isSafeInteger(value) && value>0;
function policy(c:Config):Policy|null {
 const types = c.allowedContentTypes === undefined ? ["image/webp"] as Mime[] : c.allowedContentTypes;
 const objectTtl = c.objectTtlSeconds === undefined ? DEFAULT_OBJECT_TTL : c.objectTtlSeconds;
 const signedTtl = c.signedUrlTtlSeconds === undefined ? DEFAULT_SIGNED_TTL : c.signedUrlTtlSeconds;
 if (!Array.isArray(types) || types.length===0 || !types.every(mime) ||
   !positive(objectTtl) || objectTtl>MAX_TTL || !positive(signedTtl) || signedTtl>MAX_TTL ||
   (c.maxBytes!==undefined && !positive(c.maxBytes))) return null;
 return {types,objectTtl,signedTtl,maxBytes:Math.min(MAX_BYTES,c.maxBytes??MAX_BYTES)};
}
const byKey = (env:Env,tenant:string,key:string) => env.DB.prepare("SELECT * FROM private_image_object WHERE tenant=? AND idempotency_key=?").bind(tenant,key).first<Row>();
const byId = (env:Env,tenant:string,id:string) => env.DB.prepare("SELECT * FROM private_image_object WHERE tenant=? AND media_id=?").bind(tenant,id).first<Row>();
const objectKey = (tenant:string,id:string) => PREFIX+tenant+"/"+id;
const live = (row:Row|null):row is Row => !!row && row.expires_at>now();
const ready = (row:Row|null):row is Row => live(row) && row.state==="ready";
async function digest(bytes:ArrayBuffer):Promise<string> {
 return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");
}
function receipt(row:Row,duplicate:boolean):Response {
 return json({mediaId:row.media_id,key:row.idempotency_key,createdAt:iso(row.created_at),expiresAt:iso(row.expires_at),...(duplicate?{duplicate:true}:{})},duplicate?200:201);
}
async function put(request:Request,env:Env,deps:Deps,tenant:string,key:string,p:Policy):Promise<Response> {
 const contentType=request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
 if(!mime(contentType)||!p.types.includes(contentType)) return fail("UNSUPPORTED_MEDIA_TYPE",415);
 const declared=request.headers.get("content-length");
 if(declared!==null && (!/^[0-9]+$/.test(declared)||Number(declared)>p.maxBytes)) return fail("REQUEST_TOO_LARGE",413);
 const bytes=await deps.readLimited(request,p.maxBytes);
 if(!bytes||!bytes.byteLength) return fail("REQUEST_TOO_LARGE",413);
 if(contentType==="image/png" ? !PNG.every((b,i)=>bytes[i]===b) : !deps.isWebP(bytes))
  return fail(contentType==="image/png"?"INVALID_PNG":"INVALID_WEBP",415);
 const buffer=bytes.buffer as ArrayBuffer;
 const sha=await digest(buffer);
 const id=crypto.randomUUID(), created=now();
 // D1 serializes reservation by tenant + caller key. R2 keys use the generated
 // generation ID, never the caller key; a key reused after purge cannot alias old URLs.
 await env.DB.prepare("INSERT INTO private_image_object(tenant,idempotency_key,media_id,object_key,content_type,sha256,size_bytes,state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(tenant,idempotency_key) DO NOTHING")
  .bind(tenant,key,id,objectKey(tenant,id),contentType,sha,bytes.byteLength,created,created+p.objectTtl).run();
 const row=await byKey(env,tenant,key);
 if(!row) return fail("STORAGE_UNAVAILABLE",503);
 if(row.sha256!==sha || row.content_type!==contentType || row.size_bytes!==bytes.byteLength) return fail("IDEMPOTENCY_CONFLICT",409);
 if(!live(row)) return fail("NOT_FOUND",404);
 if(row.state==="ready") return receipt(row,true);
 if(row.object_key!==objectKey(tenant,row.media_id)) return fail("STORAGE_UNAVAILABLE",503);
 // Atomic create-if-absent: interrupted pending writes are recoverable by the
 // same content; concurrent calls never overwrite an existing R2 object.
 await env.MEDIA_BUCKET.put(row.object_key,buffer,{onlyIf:{etagDoesNotMatch:"*"},sha256:sha,httpMetadata:{contentType}});
 const stored=await env.MEDIA_BUCKET.get(row.object_key);
 if(!stored) return fail("STORAGE_UNAVAILABLE",503);
 if(stored.size!==row.size_bytes){await stored.body.cancel().catch(()=>{});return fail("STORAGE_UNAVAILABLE",503);}
 const storedBytes=await new Response(stored.body).arrayBuffer();
 if(storedBytes.byteLength!==row.size_bytes || await digest(storedBytes)!==sha) return fail("STORAGE_UNAVAILABLE",503);
 const updated=await env.DB.prepare("UPDATE private_image_object SET state='ready' WHERE tenant=? AND media_id=? AND state='pending' AND expires_at>?")
  .bind(tenant,row.media_id,now()).run();
 const final=await byId(env,tenant,row.media_id);
 if(!ready(final)){
  // Compensate a late completion after purge; generation IDs are never reused.
  if(!final) await env.MEDIA_BUCKET.delete(row.object_key);
  return fail("NOT_FOUND",404);
 }
 return receipt(final,updated.meta?.changes!==1);
}
async function signedUrl(request:Request,env:Env,deps:Deps,tenant:string,key:string,p:Policy):Promise<Response> {
 const secret=env.TOKEN_SIGNING_SECRET;
 if(!secret || secret.length<32) return fail("SERVICE_UNCONFIGURED",503);
 let ttl=DEFAULT_SIGNED_TTL;
 if(request.body){
  const bytes=await deps.readLimited(request,256);
  if(!bytes)return fail("REQUEST_TOO_LARGE",413);
  if(bytes.byteLength){
   let body:unknown;
   try{body=JSON.parse(new TextDecoder().decode(bytes));}catch{return fail("INVALID_JSON",400);}
   if(!body || typeof body!=="object" || Array.isArray(body))return fail("INVALID_REQUEST",400);
   const v=(body as {ttlSeconds?:unknown}).ttlSeconds;
   if(v!==undefined){if(!positive(v))return fail("INVALID_REQUEST",400);ttl=v;}
  }
 }
 const row=await byKey(env,tenant,key);
 if(!ready(row))return fail("NOT_FOUND",404);
 const exp=Math.min(now()+Math.min(ttl,p.signedTtl),row.expires_at);
 if(exp<=now())return fail("NOT_FOUND",404);
 const sig=await deps.hmac(tenant+"."+row.media_id+"."+exp,secret);
 return json({url:"/v1/private/"+tenant+"/"+row.media_id+"?exp="+exp+"&sig="+sig,expiresAt:iso(exp)});
}
async function read(url:URL,env:Env,deps:Deps,tenant:string,id:string):Promise<Response> {
 const expString=url.searchParams.get("exp")??"", sig=url.searchParams.get("sig")??"";
 const exp=Number(expString), secret=env.TOKEN_SIGNING_SECRET;
 if(!secret||secret.length<32||!positive(exp)||String(exp)!==expString||exp<=now()||
  !/^[A-Za-z0-9_-]{43}$/.test(sig)||url.searchParams.getAll("exp").length!==1||url.searchParams.getAll("sig").length!==1)
  return fail("INVALID_SIGNATURE",403);
 const expected=await deps.hmac(tenant+"."+id+"."+exp,secret);
 if(!await deps.equalSecrets(expected,sig))return fail("INVALID_SIGNATURE",403);
 const row=await byId(env,tenant,id);
 if(!ready(row)||exp>row.expires_at||row.object_key!==objectKey(tenant,id))return fail("NOT_FOUND",404);
 const object=await env.MEDIA_BUCKET.get(row.object_key);
 if(!object)return fail("NOT_FOUND",404);
 if(row.expires_at<=now()||exp<=now()){
  await object.body.cancel().catch(()=>{});
  return exp<=now()?fail("INVALID_SIGNATURE",403):fail("NOT_FOUND",404);
 }
 return new Response(object.body,{headers:{...headers,"content-type":row.content_type,"cross-origin-resource-policy":"cross-origin"}});
}
export async function signedImages(request:Request,env:Env,deps:Deps):Promise<Response> {
 const url=new URL(request.url);
 try{
  const readMatch=READ.exec(url.pathname);
  if(readMatch && request.method==="GET")return await read(url,env,deps,readMatch[1],readMatch[2]);
  const m=WRITE.exec(url.pathname);
  if(!m || url.search || m[2]==="." || m[2]===".." || (m[3]?request.method!=="POST":request.method!=="PUT"))return fail("NOT_FOUND",404);
  if(request.headers.has("origin"))return fail("FORBIDDEN",403);
  const c=Object.hasOwn(deps.tenantMap,m[1])?deps.tenantMap[m[1]]:null;
  if(!c||typeof c.secret!=="string"||c.secret.length<32||!await deps.equalSecrets(request.headers.get("x-tenant-secret")??"",c.secret))return fail("UNAUTHORIZED",401);
  const p=policy(c);
  if(!p)return fail("SERVICE_UNCONFIGURED",503);
  return m[3]?await signedUrl(request,env,deps,m[1],m[2],p):await put(request,env,deps,m[1],m[2],p);
 }catch{return fail("STORAGE_UNAVAILABLE",503);}
}
// Delete R2 first; D1 stays as a retry receipt if R2 deletion fails. Pending
// writes get a grace interval; their read/sign eligibility still ends at expiry.
export async function purgeExpiredImages(env:Env,at=now()):Promise<{deleted:number;failed:number}> {
 const result={deleted:0,failed:0};
 let cursorExpiry=0,cursorId="";
 for(let i=0;i<PURGE_LIMIT;i++){
  let row:Row|null;
  try{
   row=await env.DB.prepare("SELECT * FROM private_image_object WHERE expires_at<=? AND (state='ready' OR expires_at<=?) AND (expires_at>? OR (expires_at=? AND media_id>?)) ORDER BY expires_at,media_id LIMIT 1")
    .bind(at,at-PENDING_GRACE,cursorExpiry,cursorExpiry,cursorId).first<Row>();
  }catch{result.failed++;break;}
  if(!row)break;
  cursorExpiry=row.expires_at;cursorId=row.media_id;
  try{
   if(row.object_key!==objectKey(row.tenant,row.media_id))throw Error("Invalid private image key");
   await env.MEDIA_BUCKET.delete(row.object_key);
   const deleted=await env.DB.prepare("DELETE FROM private_image_object WHERE tenant=? AND media_id=? AND expires_at<=?").bind(row.tenant,row.media_id,at).run();
   result.deleted+=deleted.meta?.changes??0;
  }catch{result.failed++;}
 }
 return result;
}

// Recovery for an invocation terminated after a late R2 write. A generation
// ID is allocated in D1 before any R2 write and never reused. Therefore an aged
// object in this exclusive namespace with no matching D1 row is an orphan.
// The cursor is persisted across ticks; a full pass restarts at the beginning.
// A D1 lookup failure is not absence and never authorizes deletion.
export async function sweepPrivateImageOrphans(env:Env,at=now()):Promise<{deleted:number;failed:number;scanned:number}> {
 const result={deleted:0,failed:0,scanned:0};
 if(!env.MEDIA_BUCKET.list)return result; // legacy test adapters; real R2 supports list.
 let cursor:string;
 try{
  const checkpoint=await env.DB.prepare("SELECT cursor FROM private_image_sweep WHERE singleton=1").first<{cursor:string}>();
  if(!checkpoint)throw Error("Missing sweep checkpoint");
  cursor=checkpoint.cursor;
 }catch{result.failed++;return result;}
 const advance=async(next:string)=>env.DB.prepare("UPDATE private_image_sweep SET cursor=? WHERE singleton=1 AND cursor=?").bind(next,cursor).run();
 let page:Awaited<ReturnType<NonNullable<Env["MEDIA_BUCKET"]["list"]>>>;
 try{
  page=await env.MEDIA_BUCKET.list({prefix:PREFIX,limit:PURGE_LIMIT,...(cursor?{cursor}:{})});
  if(page.truncated&&!page.cursor)throw Error("Missing continuation");
 }catch{
  result.failed++;
  // A stale provider cursor must not wedge the scan indefinitely.
  if(cursor)try{await advance("");}catch{result.failed++;}
  return result;
 }
 for(const object of page.objects.slice(0,PURGE_LIMIT)){
  result.scanned++;
  const match=OBJECT_PATH.exec(object.key);
  if(!match||!Number.isFinite(object.uploaded.getTime())||object.uploaded.getTime()>(at-PENDING_GRACE)*1000)continue;
  try{
   if(await byId(env,match[1],match[2]))continue;
   await env.MEDIA_BUCKET.delete(object.key);
   result.deleted++;
  }catch{result.failed++;}
 }
 // Failed candidates are revisited on the next full pass rather than starving
 // unrelated keys. Concurrent ticks may repeat a deletion; R2 delete is idempotent.
 try{await advance(page.truncated?page.cursor!:"");}catch{result.failed++;}
 return result;
}
