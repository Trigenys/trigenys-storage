import type { Env, DatabaseStatement } from "./worker.ts";

// REST backend v1/v2; repository paths are service-assigned, never raw R2 keys.
// No media route, CORS or global deletion. No cryptography invented here.
const ID="[a-z][a-z0-9-]{1,39}";
const ROUTE=new RegExp("^/v1/backup-repositories/("+ID+")/("+ID+")/(.*)$");
const HEX=/^[0-9a-f]{64}$/;
const KINDS=["data","keys","locks","snapshots","index"];
const MAX_OBJECT=32*1024*1024;
const MAX_OBJECTS=10000;
const MAX_REGISTRY_ROWS=100000; // includes tombstones, bounds abandoned/replayed identities
type Row={object_key:string;sha256:string;size_bytes:number;state:"pending"|"ready"|"deleting"|"deleted"};
export type Grant={transportSecretSha256:string;maxBytes:number;maxObjects:number;maxObjectBytes:number;maxRequestsPerMinute?:number;maxRequestsPerDay?:number;expiresAt?:number;mode:"append-only"|"read-only"|"maintenance"};
type Scope=[string,string,string,string];
type AllStatement=DatabaseStatement & {all<T>():Promise<{results:T[]}>};
const headers={"cache-control":"private, no-store","x-content-type-options":"nosniff","cross-origin-resource-policy":"same-origin"};
const reply=(status:number,body:BodyInit|null=null,extra:Record<string,string>={})=>new Response(body,{status,headers:{...headers,...extra}});
const hash=async(bytes:ArrayBuffer)=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
const shaText=(s:string)=>hash(new TextEncoder().encode(s).buffer);
export function validGrant(g:unknown):g is Grant{
 if(!g||typeof g!=="object"||Array.isArray(g))return false;
 const a=g as Grant;
 return typeof a.transportSecretSha256==="string"&&HEX.test(a.transportSecretSha256)
  &&Number.isSafeInteger(a.maxBytes)&&a.maxBytes>0&&a.maxBytes<=50*1024**3
  &&Number.isSafeInteger(a.maxObjects)&&a.maxObjects>0&&a.maxObjects<=MAX_OBJECTS
  &&Number.isSafeInteger(a.maxObjectBytes)&&a.maxObjectBytes>0&&a.maxObjectBytes<=MAX_OBJECT
  &&(a.maxRequestsPerMinute===undefined||Number.isSafeInteger(a.maxRequestsPerMinute)&&a.maxRequestsPerMinute>=1&&a.maxRequestsPerMinute<=240)
  &&(a.maxRequestsPerDay===undefined||Number.isSafeInteger(a.maxRequestsPerDay)&&a.maxRequestsPerDay>=1&&a.maxRequestsPerDay<=10000)
  &&(a.expiresAt===undefined||Number.isSafeInteger(a.expiresAt)&&a.expiresAt>0)
  &&["append-only","read-only","maintenance"].includes(a.mode);
}
export type BackupGrantPolicyResolver=(tenant:string,repository:string,now:number)=>Promise<Grant|null>;
async function grant(request:Request,env:Env,tenant:string,repo:string,equal:(a:string,b:string)=>Promise<boolean>,resolvePolicy?:BackupGrantPolicyResolver):Promise<Grant|null>{
 try{
  const auth=request.headers.get("authorization")??"";
  if(auth.length>1024||!/^Basic [A-Za-z0-9+/]+={0,2}$/.test(auth))return null;
  const raw=atob(auth.slice(6)),colon=raw.indexOf(":");
  if(colon<0||raw.slice(0,colon)!==tenant)return null;
  const secret=raw.slice(colon+1);
  if(secret.length<32||secret.length>256||!/^[\x21-\x7e]+$/.test(secret))return null;
  // Internal injection only: no request or environment switch can select it.
  if(resolvePolicy){
   const now=Math.floor(Date.now()/1000),g=await resolvePolicy(tenant,repo,now);
   if(!validGrant(g)||g.expiresAt!==undefined&&g.expiresAt<=Math.floor(Date.now()/1000))return null;
   if(tenant.startsWith("backup-canary-")&&(g.expiresAt===undefined||g.expiresAt>now+3600||g.maxBytes>8*1024*1024||g.maxObjects>128||g.mode!=="append-only"))return null;
   return await equal(await shaText(secret),g.transportSecretSha256)?g:null;
  }
  const config=JSON.parse(env.BACKUP_REPOSITORIES_JSON??"{}");
  if(!config||typeof config!=="object"||!Object.hasOwn(config,tenant))return null;
  const repos=config[tenant]?.backupRepositories;
  if(!repos||typeof repos!=="object"||!Object.hasOwn(repos,repo))return null;
  const g=repos[repo];if(!validGrant(g))return null;
  const now=Math.floor(Date.now()/1000);
  if(g.expiresAt!==undefined&&g.expiresAt<=now)return null;
  if(tenant.startsWith("backup-canary-")&&(g.expiresAt===undefined||g.expiresAt>now+3600||g.maxBytes>8*1024*1024||g.maxObjects>128||g.mode!=="append-only"))return null;
  // A transport credential cannot be assigned to two repositories, even within one tenant.
  for(const [t,v] of Object.entries(config)){
   const others=(v as {backupRepositories?:Record<string,unknown>}|null)?.backupRepositories;
   if(!others||typeof others!=="object")continue;
   for(const [r,o] of Object.entries(others))if((t!==tenant||r!==repo)&&validGrant(o)&&o.transportSecretSha256===g.transportSecretSha256)return null;
  }
  return await equal(await shaText(secret),g.transportSecretSha256)?g:null;
 }catch{return null;}
}
async function bounded(stream:ReadableStream|null,limit:number):Promise<ArrayBuffer|null>{
 if(!stream)return null;
 const reader=stream.getReader();const chunks:Uint8Array[]=[];let n=0;
 try{
  for(;;){const r=await reader.read();if(r.done)break;
   if(!(r.value instanceof Uint8Array))return null;
   n+=r.value.byteLength;if(n>limit){await reader.cancel().catch(()=>{});return null;}chunks.push(r.value);}
 }catch{return null;}finally{reader.releaseLock();}
 if(!n)return null;
 const out=new Uint8Array(n);let off=0;for(const c of chunks){out.set(c,off);off+=c.byteLength;}return out.buffer;
}
const key=(s:Scope)=>"backups/restic/v1/"+s.join("/");
const lookup=(e:Env,s:Scope)=>e.DB.prepare("SELECT object_key,sha256,size_bytes,state FROM backup_object WHERE tenant=? AND repository=? AND kind=? AND name=?").bind(...s).first<Row>();
const consistent=(s:Scope,r:Row)=>r.object_key===key(s)&&HEX.test(r.sha256)&&Number.isSafeInteger(r.size_bytes)&&r.size_bytes>0&&r.size_bytes<=MAX_OBJECT;
async function verified(e:Env,s:Scope,r:Row){
 if(!consistent(s,r))return null;
 const o=await e.MEDIA_BUCKET.get(r.object_key);if(!o)return null;
 if(o.size!==r.size_bytes){await o.body.cancel().catch(()=>{});return null;}
 const b=await bounded(o.body,r.size_bytes);return b&&b.byteLength===r.size_bytes&&await hash(b)===r.sha256?b:null;
}
function rangeOf(raw:string,n:number):[number,number]|null{
 const m=/^bytes=(\d*)-(\d*)$/.exec(raw);if(!m||(!m[1]&&!m[2]))return null;
 const a=m[1]?Number(m[1]):null,b=m[2]?Number(m[2]):null;
 if((a!==null&&!Number.isSafeInteger(a))||(b!==null&&!Number.isSafeInteger(b)))return null;
 if(a===null)return b&&b>0?[Math.max(0,n-b),n-1]:null;
 return a<n&&(b===null||b>=a)?[a,Math.min(n-1,b??n-1)]:null;
}
export async function backupRepositories(request:Request,env:Env,equal:(a:string,b:string)=>Promise<boolean>,resolvePolicy?:BackupGrantPolicyResolver):Promise<Response>{
 const url=new URL(request.url),m=ROUTE.exec(url.pathname);
 if(env.BACKUP_REPOSITORIES_ENABLED!=="true"||!m)return reply(404);
 if(request.headers.has("origin"))return reply(403);
 const [,tenant,repo,tail]=m;
 const g=await grant(request,env,tenant,repo,equal,resolvePolicy);
 if(!g)return reply(401,null,{"www-authenticate":'Basic realm="Private backup repository"'});
 const method=request.method;
 // Only authorized traffic reaches the quota/write path. Candidate policy lookup
 // itself uses D1; anonymous abuse must be bounded before live cutover.
 // Atomic minute/day budgets bound expensive
 // authenticated operations; infrastructure-level anonymous abuse is separate.
 try {
  const minute=Math.floor(Date.now()/60000),day=Math.floor(minute/1440);
  const result=await env.DB.prepare("INSERT INTO backup_request_budget(tenant,repository,minute,day,minute_requests,day_requests) VALUES(?,?,?,?,1,1) ON CONFLICT(tenant,repository) DO UPDATE SET minute=excluded.minute,day=excluded.day,minute_requests=CASE WHEN minute=excluded.minute THEN minute_requests+1 ELSE 1 END,day_requests=CASE WHEN day=excluded.day THEN day_requests+1 ELSE 1 END WHERE excluded.minute>=minute AND excluded.day>=day AND (minute!=excluded.minute OR minute_requests<?) AND (day!=excluded.day OR day_requests<?)").bind(tenant,repo,minute,day,g.maxRequestsPerMinute??120,g.maxRequestsPerDay??5000).run();
  if(result.meta?.changes!==1)return reply(429,null,{"retry-after":"60"});
 }catch{return reply(503);}
 if(tail===""&&url.search==="?create=true"&&method==="POST")return reply(g.mode==="read-only"?403:200);
 if(url.search)return reply(404);
 if(tail==="")return reply(method==="DELETE"?403:404);
 try{
  if(KINDS.some(k=>tail===k+"/")&&method==="GET"){
   const kind=tail.slice(0,-1);
   const result=await (env.DB.prepare("SELECT name,size_bytes FROM backup_object WHERE tenant=? AND repository=? AND kind=? AND state='ready' ORDER BY name LIMIT ?").bind(tenant,repo,kind,MAX_OBJECTS+1) as AllStatement).all<{name:string;size_bytes:number}>();
   if(result.results.length>MAX_OBJECTS)return reply(503);
   const v2=(request.headers.get("accept")??"").includes("application/vnd.x.restic.rest.v2");
   return reply(200,JSON.stringify(result.results.map(r=>v2?{name:r.name,size:r.size_bytes}:r.name)),{"content-type":v2?"application/vnd.x.restic.rest.v2":"application/vnd.x.restic.rest.v1"});
  }
  const parts=tail.split("/");
  const s:Scope=tail==="config"?[tenant,repo,"config","config"]:[tenant,repo,parts[0],parts[1]];
  if(tail!=="config"&&(parts.length!==2||!KINDS.includes(parts[0])||!HEX.test(parts[1]??"")))return reply(404);
  if(method==="POST"){
   if(g.mode==="read-only")return reply(403);
   const length=request.headers.get("content-length");
   if(length!==null&&(!/^\d+$/.test(length)||Number(length)>g.maxObjectBytes))return reply(413);
   const bytes=await bounded(request.body,g.maxObjectBytes);if(!bytes)return reply(413);
   const sha=await hash(bytes);
   // Restic's object ID is SHA-256 of stored bytes (except config).
   if(s[2]!=="config"&&s[3]!==sha)return reply(400);
   // Single D1 statement serializes reservations, including in-flight uploads.
   // Existing retries are matched below; pending rows count until reconciled.
   await env.DB.prepare("INSERT OR IGNORE INTO backup_object(tenant,repository,kind,name,object_key,sha256,size_bytes,state) SELECT ?,?,?,?,?,?,?,'pending' WHERE (SELECT count(*) FROM backup_object WHERE tenant=? AND repository=?) < ? AND (SELECT count(*) FROM backup_object WHERE tenant=? AND repository=? AND state!='deleted') < ? AND (SELECT coalesce(sum(size_bytes),0) FROM backup_object WHERE tenant=? AND repository=? AND state!='deleted') + ? <= ?").bind(...s,key(s),sha,bytes.byteLength,tenant,repo,MAX_REGISTRY_ROWS,tenant,repo,g.maxObjects,tenant,repo,bytes.byteLength,g.maxBytes).run();
   const row=await lookup(env,s);
   if(!row)return reply(507);
   if(!consistent(s,row)||row.sha256!==sha||row.size_bytes!==bytes.byteLength||!["pending","ready"].includes(row.state))return reply(409);
   if(row.state==="pending")await env.MEDIA_BUCKET.put(row.object_key,bytes,{onlyIf:{etagDoesNotMatch:"*"},sha256:sha,httpMetadata:{contentType:"application/octet-stream"}});
   if(!await verified(env,s,row))return reply(503);
   await env.DB.prepare("UPDATE backup_object SET state='ready' WHERE tenant=? AND repository=? AND kind=? AND name=? AND state='pending'").bind(...s).run();
   const final=await lookup(env,s);
   if(final?.state==="ready")return reply(200);
   // A concurrent lock/maintenance deletion may have won after this writer's
   // conditional put. A tombstone never becomes readable or reusable.
   if(final?.state==="deleted"||final?.state==="deleting")await env.MEDIA_BUCKET.delete(row.object_key);
   return reply(409);
  }
  if(method==="GET"||method==="HEAD"){
   const row=await lookup(env,s);if(!row||row.state!=="ready")return reply(404);
   const bytes=await verified(env,s,row);if(!bytes)return reply(503);
   if((await lookup(env,s))?.state!=="ready")return reply(404);
   const h={"content-type":"application/octet-stream","content-length":String(bytes.byteLength),"accept-ranges":"bytes"};
   if(method==="HEAD")return reply(200,null,h);
   const range=request.headers.get("range");
   if(range){const r=rangeOf(range,bytes.byteLength);if(!r)return reply(416,null,{"content-range":"bytes */"+bytes.byteLength});
    const [a,b]=r;return reply(206,bytes.slice(a,b+1),{...h,"content-length":String(b-a+1),"content-range":"bytes "+a+"-"+b+"/"+bytes.byteLength});}
   return reply(200,bytes,h);
  }
  if(method==="DELETE"){
   if(g.mode==="read-only"||(s[2]!=="locks"&&g.mode!=="maintenance")||s[2]==="config")return reply(403);
   const row=await lookup(env,s);if(!row||row.state==="deleted")return reply(200);
   if(!consistent(s,row)||row.state==="pending")return reply(409);
   await env.DB.prepare("UPDATE backup_object SET state='deleting' WHERE tenant=? AND repository=? AND kind=? AND name=? AND state='ready'").bind(...s).run();
   if((await lookup(env,s))?.state!=="deleting")return reply(409);
   await env.MEDIA_BUCKET.delete(row.object_key);
   await env.DB.prepare("UPDATE backup_object SET state='deleted' WHERE tenant=? AND repository=? AND kind=? AND name=? AND state='deleting'").bind(...s).run();
   return reply(200);
  }
  return reply(405);
 }catch{return reply(503);}
}
