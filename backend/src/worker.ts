import { signedImages, purgeExpiredImages, sweepPrivateImageOrphans } from "./signedImages.ts";
import { backupRepositories } from "./backupRepositories.ts";
import { privateDocuments } from "./privateDocuments.ts";
import { runMigrationBatch } from "./migration.ts";
import { bearer, isFirebaseConfig, isModerator, verifyFirebaseToken, type FirebaseAuthConfig, type FirebaseUser } from "./firebaseAuth.ts";

export interface DatabaseStatement {
  bind(...values: unknown[]): DatabaseStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<{ meta?: { changes?: number } }>;
}
export interface DatabaseBinding { prepare(sql: string): DatabaseStatement }
export interface BucketBinding {
  put(key: string, body: ArrayBuffer, options?: { httpMetadata?: { contentType: string }; onlyIf?: { etagDoesNotMatch: string }; sha256?: string }): Promise<unknown>;
  get(key: string): Promise<{ body: ReadableStream; httpMetadata?: { contentType?: string }; size?: number } | null>;
  delete(key: string): Promise<void>;
  list?(options: { prefix: string; limit: number; cursor?: string }): Promise<{ objects: { key: string; uploaded: Date }[]; truncated: boolean; cursor?: string }>;
}
export interface Env {
  MEDIA_BUCKET: BucketBinding;
  DB: DatabaseBinding;
  TENANT_CONFIG_JSON?: string;
  /** Non-secret per-tenant policies; each tenant's secret is its own Worker secret TENANT_SECRET_<NAME>. */
  TENANTS_JSON?: string;
  BACKUP_REPOSITORIES_ENABLED?: string;
  /** Independent backup grants; never overwrite the existing media tenant secret map. */
  BACKUP_REPOSITORIES_JSON?: string;
  PRIVATE_DOCUMENTS_ENABLED?: string;
  /** Candidate opt-in; migration and all-writer cutover require separate review. */
  PRIVATE_DOCUMENT_GC_ADMISSION_ENABLED?: string;
  PRIVATE_DOCUMENT_SCOPES_JSON?: string;
  /** Non-secret tenant map, versioned in the Worker config: end-user (Firebase) tenants only. */
  END_USER_TENANTS_JSON?: string;
  TOKEN_SIGNING_SECRET?: string;
  MIGRATION_ENABLED?: string;
  MIGRATION_SOURCES_JSON?: string;
}
type Tenant = {
  secret?: string; allowedOrigins?: string[]; maxBytes?: number;
  allowedContentTypes?: ("image/webp" | "image/png")[];
  objectTtlSeconds?: number;
  signedUrlTtlSeconds?: number;
  /** End-user auth for tenants without a trusted backend (see firebaseAuth.ts). */
  auth?: FirebaseAuthConfig;
  /** Visibility of end-user uploads. "private" keeps media hidden until a moderator publishes it. */
  uploadVisibility?: "public" | "private";
  /** Cap on private (unpublished) media per end user. Default 20. */
  maxPendingPerSubject?: number;
  /** Cache-Control for public media. Default immutable; use a bounded max-age when media may be revoked. */
  publicCacheControl?: string;
};
type Visibility = "public" | "private";
type TokenClaims = {
  v: 1; scope: "upload"; tenant: string; id: string; folder: string;
  contentType: "image/webp"; maxBytes: number; visibility: Visibility; exp: number; sub?: string;
};
const MAX_BYTES = 8 * 1024 * 1024;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TENANT_RE = /^[a-z][a-z0-9-]{1,39}$/;
const FOLDER_RE = /^[a-z][a-z0-9-]{0,39}$/;
// Resized renditions uploaded by the client after the original (no server-side resizing).
export const VARIANTS = ["w320","w800"] as const;
type Variant = typeof VARIANTS[number];
const isVariant = (value: string): value is Variant => (VARIANTS as readonly string[]).includes(value);
const IMMUTABLE = "public, max-age=31536000, immutable";
// A missing variant falls back to the original briefly: it may still be uploading.
const FALLBACK_CACHE = "public, max-age=300";
const textEncoder = new TextEncoder();
function json(value: unknown, status = 200, headers: Record<string,string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      "x-content-type-options": "nosniff", "access-control-allow-origin": "*", ...headers }
  });
}
function fail(message: string, status: number): Response {
  return json({ error: message }, status);
}
function encode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function decode(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw Error("Invalid token");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
function parseTenantMap(raw: string | undefined): Record<string, Tenant> {
  try {
    const data: unknown = JSON.parse(raw || "{}");
    if (!data || Array.isArray(data) || typeof data !== "object") return {};
    return data as Record<string, Tenant>;
  } catch { return {}; }
}
/** Per-tenant secrets: policy in TENANTS_JSON, secret in its own binding (name "a-b" → TENANT_SECRET_A_B). */
export function isolatedTenants(env: Env): Record<string, Tenant> {
  const bindings = env as unknown as Record<string, unknown>;
  const out: Record<string, Tenant> = {};
  for (const [name, policy] of Object.entries(parseTenantMap(env.TENANTS_JSON))) {
    if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name) || !policy || typeof policy !== "object" || "secret" in policy) continue;
    const secret = bindings["TENANT_SECRET_" + name.toUpperCase().replaceAll("-", "_")];
    if (typeof secret === "string" && secret.length >= 32) out[name] = { ...policy, secret };
  }
  return out;
}
/** Tenants authenticated by a server secret. The historical map always wins on a name clash. */
function trustedTenants(env: Env): Record<string, Tenant> {
  return { ...isolatedTenants(env), ...parseTenantMap(env.TENANT_CONFIG_JSON) };
}
function tenants(env: Env): Record<string, Tenant> {
  const secretTenants = trustedTenants(env);
  const merged: Record<string, Tenant> = { ...secretTenants };
  // Public entries never carry a secret and never override a secret-configured tenant.
  for (const [name, tenant] of Object.entries(parseTenantMap(env.END_USER_TENANTS_JSON))) {
    if (Object.hasOwn(secretTenants, name) || !tenant || typeof tenant !== "object") continue;
    if ("secret" in tenant || !isFirebaseConfig(tenant.auth)) continue;
    merged[name] = tenant;
  }
  return merged;
}
async function hmac(message: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", textEncoder.encode(secret), {
    name: "HMAC", hash: "SHA-256"
  }, false, ["sign"]);
  return encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, textEncoder.encode(message))));
}
export async function equalSecrets(a: string, b: string): Promise<boolean> {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const ah = await crypto.subtle.digest("SHA-256", textEncoder.encode(a));
  const bh = await crypto.subtle.digest("SHA-256", textEncoder.encode(b));
  const left = new Uint8Array(ah); const right = new Uint8Array(bh);
  let diff = 0; for (let i=0; i<left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}
export async function signToken(claims: TokenClaims, secret: string): Promise<string> {
  const payload = encode(textEncoder.encode(JSON.stringify(claims)));
  return payload + "." + await hmac(payload, secret);
}
export async function verifyToken(token: string, secret: string, now = Math.floor(Date.now()/1000)): Promise<TokenClaims | null> {
  if (!secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return null;
  const expected = await hmac(parts[0], secret);
  if (!(await equalSecrets(expected, parts[1]))) return null;
  try {
    const claims = JSON.parse(new TextDecoder().decode(decode(parts[0]))) as TokenClaims;
    if (claims.v !== 1 || claims.scope !== "upload" || !TENANT_RE.test(claims.tenant)
      || !ID_RE.test(claims.id) || !FOLDER_RE.test(claims.folder)
      || claims.contentType !== "image/webp" || (claims.visibility !== "public" && claims.visibility !== "private")
      || (claims.sub !== undefined && (typeof claims.sub !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(claims.sub)))
      || !Number.isSafeInteger(claims.maxBytes) || claims.maxBytes < 1 || claims.maxBytes > MAX_BYTES
      || !Number.isSafeInteger(claims.exp) || claims.exp < now || claims.exp > now+300) return null;
    return claims;
  } catch { return null; }
}
export function isWebP(bytes: Uint8Array): boolean {
  if (bytes.length < 16) return false;
  const ascii = (offset: number, s: string) => Array.from(s).every((c, i) => bytes[offset+i] === c.charCodeAt(0));
  return ascii(0,"RIFF") && ascii(8,"WEBP") && (ascii(12,"VP8 ") || ascii(12,"VP8L") || ascii(12,"VP8X"))
    && ((bytes[4] | (bytes[5]<<8) | (bytes[6]<<16) | (bytes[7]<<24)) >>> 0) === bytes.length-8;
}
async function authorize(request: Request, env: Env): Promise<Response> {
  if (!env.TOKEN_SIGNING_SECRET || env.TOKEN_SIGNING_SECRET.length < 32) return fail("SERVICE_UNCONFIGURED", 503);
  if (Number(request.headers.get("content-length") || "0") > 2048) return fail("REQUEST_TOO_LARGE", 413);
  let body: { tenant?: unknown; folder?: unknown; maxBytes?: unknown; contentType?: unknown };
  try { body = await request.json() as typeof body; } catch { return fail("INVALID_JSON",400); }
  const tenant = body.tenant;
  const folder = body.folder;
  if (typeof tenant !== "string" || !TENANT_RE.test(tenant) || typeof folder !== "string" || !FOLDER_RE.test(folder)) return fail("INVALID_REQUEST",400);
  const client = tenants(env)[tenant];
  if (!client) return fail("UNAUTHORIZED",401);
  // Trusted backend (tenant secret) or, when configured, the end user's own ID token.
  let user: FirebaseUser | null = null;
  const secretHeader = request.headers.get("x-tenant-secret");
  if (secretHeader !== null || !client.auth) {
    if (!client.secret || client.secret.length < 32 || !(await equalSecrets(secretHeader || "", client.secret))) return fail("UNAUTHORIZED",401);
  } else {
    const idToken = bearer(request);
    user = idToken && isFirebaseConfig(client.auth) ? await verifyFirebaseToken(idToken, client.auth) : null;
    if (!user) return fail("UNAUTHORIZED",401);
  }
  if (body.contentType !== "image/webp") return fail("UNSUPPORTED_MEDIA_TYPE",415);
  const maxAllowed = Math.min(MAX_BYTES, Number.isSafeInteger(client.maxBytes) && (client.maxBytes as number)>0 ? client.maxBytes as number : MAX_BYTES);
  if (!Number.isSafeInteger(body.maxBytes) || (body.maxBytes as number) < 1 || (body.maxBytes as number) > maxAllowed) return fail("INVALID_SIZE",400);
  const visibility: Visibility = user && client.uploadVisibility !== "public" ? "private" : "public";
  if (user && visibility === "private") {
    const limit = Number.isSafeInteger(client.maxPendingPerSubject) && (client.maxPendingPerSubject as number) > 0 ? client.maxPendingPerSubject as number : 20;
    const pending = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM media WHERE tenant=? AND owner_subject=? AND visibility='private' AND status<>'deleted'"
    ).bind(tenant,user.subject).first<{n:number}>().catch(() => null);
    if (!pending) return fail("STORAGE_UNAVAILABLE",503);
    if (Number(pending.n) >= limit) return fail("PENDING_LIMIT_REACHED",429);
  }
  const claims: TokenClaims = {v:1,scope:"upload",tenant,id:crypto.randomUUID(),folder,contentType:"image/webp",maxBytes:body.maxBytes as number,visibility,exp:Math.floor(Date.now()/1000)+180};
  if (user) claims.sub = user.subject;
  const token = await signToken(claims, env.TOKEN_SIGNING_SECRET);
  return json({token,mediaId:claims.id,uploadUrl:"/v1/uploads/"+tenant+"/"+claims.id,
    mediaUrl:"/v1/media/"+tenant+"/"+claims.id,visibility,expiresAt:new Date(claims.exp*1000).toISOString()},201);
}
async function readLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > limit) { await reader.cancel().catch(()=>{}); return null; }
      chunks.push(next.value);
    }
  } catch { await reader.cancel().catch(()=>{}); return null; }
  const all = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk,offset); offset += chunk.byteLength; }
  return all;
}
async function readUpload(request: Request, env: Env, tenant: string, id: string): Promise<{claims: TokenClaims; buffer: ArrayBuffer} | Response> {
  const auth = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(request.headers.get("authorization") || "");
  const claims = auth ? await verifyToken(auth[1],env.TOKEN_SIGNING_SECRET || "") : null;
  if (!claims || claims.tenant !== tenant || claims.id !== id) return fail("UNAUTHORIZED",401);
  if (!tenants(env)[tenant]) return fail("UNKNOWN_TENANT",403);
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/webp") return fail("UNSUPPORTED_MEDIA_TYPE",415);
  const declared = Number(request.headers.get("content-length") || "0");
  if (declared > claims.maxBytes) return fail("REQUEST_TOO_LARGE",413);
  const bytes = await readLimited(request, claims.maxBytes);
  if (!bytes || bytes.byteLength === 0) return fail("REQUEST_TOO_LARGE",413);
  if (!isWebP(bytes)) return fail("INVALID_WEBP",415);
  return {claims, buffer: bytes.buffer as ArrayBuffer};
}
function variantKey(objectKey: string, variant: Variant): string {
  return objectKey.replace(/\.webp$/, "@"+variant+".webp");
}
async function upload(request: Request, env: Env, tenant: string, id: string): Promise<Response> {
  const read = await readUpload(request, env, tenant, id);
  if (read instanceof Response) return read;
  const {claims, buffer} = read;
  const key = "tenants/"+tenant+"/"+claims.folder+"/"+claims.id+".webp";
  // Backend-authorized public uploads keep the original statement (no dependency on migration 0004).
  const inserted = await (claims.sub === undefined && claims.visibility === "public"
    ? env.DB.prepare(
      "INSERT OR IGNORE INTO media(id, tenant, folder, object_key, status, visibility, content_type, size_bytes, created_at) VALUES(?, ?, ?, ?, 'pending', 'public', 'image/webp', ?, datetime('now'))"
    ).bind(id,tenant,claims.folder,key,buffer.byteLength)
    : env.DB.prepare(
      "INSERT OR IGNORE INTO media(id, tenant, folder, object_key, size_bytes, visibility, owner_subject, status, content_type, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'pending', 'image/webp', datetime('now'))"
    ).bind(id,tenant,claims.folder,key,buffer.byteLength,claims.visibility,claims.sub ?? null)).run();
  if (inserted.meta?.changes !== 1) return fail("TOKEN_ALREADY_USED",409);
  try {
    await env.MEDIA_BUCKET.put(key,buffer,{httpMetadata:{contentType:"image/webp"}});
    const result = await env.DB.prepare("UPDATE media SET status='ready' WHERE id=? AND tenant=? AND status='pending'")
      .bind(id,tenant).run();
    if (result.meta?.changes !== 1) throw new Error("Unable to finalize metadata");
  } catch {
    try {await env.MEDIA_BUCKET.delete(key);} catch {}
    try {await env.DB.prepare("DELETE FROM media WHERE id=? AND tenant=? AND status='pending'").bind(id,tenant).run();}catch {}
    return fail("UPLOAD_FAILED",503);
  }
  return json({id,tenant,url:"/v1/media/"+tenant+"/"+id},201);
}
function publicCache(env: Env, tenant: string): string {
  const value = tenants(env)[tenant]?.publicCacheControl;
  return typeof value === "string" && /^public, max-age=\d{1,8}(, immutable)?$/.test(value) ? value : IMMUTABLE;
}
async function media(env: Env, tenant: string, id: string, request?: Request): Promise<Response> {
  if (!TENANT_RE.test(tenant) || !ID_RE.test(id)) return fail("NOT_FOUND",404);
  const record = await env.DB.prepare(
    "SELECT object_key FROM media WHERE id=? AND tenant=? AND status='ready' AND visibility='public'"
  ).bind(id,tenant).first<{object_key:string}>();
  if (!record) return request && bearer(request) ? privateMedia(request, env, tenant, id) : fail("NOT_FOUND",404);
  return serve(env, record.object_key, tenant, id, publicCache(env, tenant));
}
type OwnedRecord = { object_key: string; owner_subject: string | null; visibility: Visibility; status: string };
/** Authenticates the end user and loads the record: owner or moderator only; 404 otherwise, to hide existence. */
async function authorizeMedia(request: Request, env: Env, tenant: string, id: string,
  options: { moderatorOnly?: boolean; includeDeleted?: boolean } = {}): Promise<OwnedRecord | Response> {
  if (!TENANT_RE.test(tenant) || !ID_RE.test(id)) return fail("NOT_FOUND",404);
  const config = tenants(env)[tenant]?.auth;
  const token = bearer(request);
  if (!config || !isFirebaseConfig(config) || !token) return fail("UNAUTHORIZED",401);
  const user = await verifyFirebaseToken(token, config);
  if (!user) return fail("UNAUTHORIZED",401);
  let record: OwnedRecord | null;
  try {
    record = await env.DB.prepare(
      "SELECT object_key, owner_subject, visibility, status FROM media WHERE id=? AND tenant=? AND status IN ('ready','deleted')"
    ).bind(id,tenant).first<OwnedRecord>();
  } catch { return fail("STORAGE_UNAVAILABLE",503); }
  if (!record || (record.status === "deleted" && !options.includeDeleted)) return fail("NOT_FOUND",404);
  const owner = record.owner_subject !== null && record.owner_subject === user.subject;
  if ((options.moderatorOnly || !owner) && !(await isModerator(user, config))) return fail("NOT_FOUND",404);
  return record;
}
async function privateMedia(request: Request, env: Env, tenant: string, id: string): Promise<Response> {
  const record = await authorizeMedia(request, env, tenant, id);
  if (record instanceof Response) return record;
  return serve(env, record.object_key, tenant, id, "private, no-store");
}
/** Moderator decision: publish ("public") or withdraw ("private"). Idempotent. */
async function setVisibility(request: Request, env: Env, tenant: string, id: string): Promise<Response> {
  if (Number(request.headers.get("content-length") || "0") > 256) return fail("REQUEST_TOO_LARGE",413);
  let body: { visibility?: unknown };
  try { body = await request.json() as typeof body; } catch { return fail("INVALID_JSON",400); }
  if (body.visibility !== "public" && body.visibility !== "private") return fail("INVALID_REQUEST",400);
  const record = await authorizeMedia(request, env, tenant, id, { moderatorOnly: true });
  if (record instanceof Response) return record;
  if (record.visibility !== body.visibility) {
    await env.DB.prepare("UPDATE media SET visibility=? WHERE id=? AND tenant=? AND status='ready'").bind(body.visibility,id,tenant).run();
  }
  return json({id,tenant,visibility:body.visibility});
}
/** Owner or moderator. Idempotent: retrying a deletion re-attempts object removal. */
async function removeMedia(request: Request, env: Env, tenant: string, id: string): Promise<Response> {
  const record = await authorizeMedia(request, env, tenant, id, { includeDeleted: true });
  if (record instanceof Response) return record;
  if (record.status !== "deleted") {
    await env.DB.prepare("UPDATE media SET status='deleted', visibility='private', deleted_at=datetime('now') WHERE id=? AND tenant=?").bind(id,tenant).run();
  }
  const keys = [record.object_key, ...VARIANTS.map((v) => variantKey(record.object_key, v))];
  try { for (const key of keys) await env.MEDIA_BUCKET.delete(key); } catch { return fail("DELETE_INCOMPLETE",503); }
  return new Response(null,{status:204,headers:{"cache-control":"no-store","access-control-allow-origin":"*"}});
}
/** Same token as the original, within its lifetime; each variant can be written once. */
async function uploadVariant(request: Request, env: Env, tenant: string, id: string, variant: Variant): Promise<Response> {
  const read = await readUpload(request, env, tenant, id);
  if (read instanceof Response) return read;
  const {claims, buffer} = read;
  const marker = ","+variant;
  const claimed = await env.DB.prepare(
    "UPDATE media SET variants = COALESCE(variants,'') || ? WHERE id=? AND tenant=? AND status='ready' AND instr(COALESCE(variants,''), ?) = 0"
  ).bind(marker,id,tenant,marker).run();
  if (claimed.meta?.changes !== 1) return fail("VARIANT_UNAVAILABLE",409);
  const key = variantKey("tenants/"+tenant+"/"+claims.folder+"/"+id+".webp", variant);
  try {
    await env.MEDIA_BUCKET.put(key,buffer,{httpMetadata:{contentType:"image/webp"}});
  } catch {
    try {await env.DB.prepare("UPDATE media SET variants = replace(variants, ?, '') WHERE id=? AND tenant=?").bind(marker,id,tenant).run();} catch {}
    return fail("UPLOAD_FAILED",503);
  }
  return json({id,tenant,url:"/v1/media/"+tenant+"/"+id+"/"+variant},201);
}
async function mediaVariant(env: Env, tenant: string, id: string, variant: Variant, request?: Request): Promise<Response> {
  if (!TENANT_RE.test(tenant) || !ID_RE.test(id)) return fail("NOT_FOUND",404);
  let record: {object_key:string; variants:string|null} | null;
  try {
    record = await env.DB.prepare(
      "SELECT object_key, variants FROM media WHERE id=? AND tenant=? AND status='ready' AND visibility='public'"
    ).bind(id,tenant).first<{object_key:string; variants:string|null}>();
  } catch {
    // Registry not migrated yet (no variants column): the original stays reachable.
    return media(env, tenant, id);
  }
  // Unpublished media: the original only, for its owner or a moderator.
  if (!record) return request && bearer(request) ? privateMedia(request, env, tenant, id) : fail("NOT_FOUND",404);
  if ((record.variants || "").split(",").includes(variant)) {
    return serve(env, variantKey(record.object_key, variant), tenant, id, publicCache(env, tenant));
  }
  return serve(env, record.object_key, tenant, id, FALLBACK_CACHE);
}
async function serve(env: Env, key: string, tenant: string, id: string, cacheControl: string): Promise<Response> {
  const object = await env.MEDIA_BUCKET.get(key);
  if (!object) return fail("NOT_FOUND",404);
  return new Response(object.body,{status:200,headers:{
    "content-type":"image/webp",
    // Workers Cache stores successful public media before Worker execution.
    // Content-address-like opaque IDs are never overwritten; purge before future deletion.
    "cache-control":cacheControl,
    "cache-tag":"trigenys-storage,tenant-"+tenant+",media-"+tenant+"-"+id,
    "x-content-type-options":"nosniff",
    "access-control-allow-origin":"*",
    "cross-origin-resource-policy":"cross-origin"
  }});
}
export default {
  async scheduled(_event: unknown, env: Env): Promise<void> {
    // Numeric summaries only; never log source URLs, credentials or capabilities.
    const purge = await purgeExpiredImages(env);
    console.log("Private image expiry", JSON.stringify(purge));
    const sweep = await sweepPrivateImageOrphans(env);
    console.log("Private image reconciliation", JSON.stringify(sweep));
    const result = await runMigrationBatch(env);
    console.log('Storage migration', JSON.stringify(result));
  },
  async fetch(request: Request,env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v1/tenants/") || url.pathname.startsWith("/v1/private/")) {
      return signedImages(request, env, { tenantMap: trustedTenants(env), equalSecrets, hmac, readLimited, isWebP });
    }
    if (url.pathname.startsWith("/v1/backup-repositories/")) return backupRepositories(request,env,equalSecrets);
    if (url.pathname.startsWith("/v1/private-documents/")) return privateDocuments(request,env,{equalSecrets});
    if (request.method === "OPTIONS" && (url.pathname.startsWith("/v1/uploads/") || url.pathname.startsWith("/v1/media/"))) {
      return new Response(null,{status:204,headers:{
        "access-control-allow-origin":"*","access-control-allow-methods":"GET, POST, PUT, DELETE, OPTIONS",
        "access-control-allow-headers":"Authorization, Content-Type",
        "access-control-max-age":"600","vary":"origin"
      }});
    }
    if (url.pathname === "/health" && request.method === "GET") return json({
      status:env.MEDIA_BUCKET && env.DB ? "ok" : "degraded", service:"trigenys-storage",
      tenantCredentialsConfigured: Object.keys(tenants(env)).length > 0,
      tokenSigningConfigured:Boolean(env.TOKEN_SIGNING_SECRET && env.TOKEN_SIGNING_SECRET.length >= 32)
    });
    if (url.pathname === "/v1/uploads/authorize" && request.method === "POST") return authorize(request,env);
    const uploadMatch = /^\/v1\/uploads\/([a-z][a-z0-9-]{1,39})\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (uploadMatch && request.method === "PUT") return upload(request,env,uploadMatch[1],uploadMatch[2]);
    const mediaMatch = /^\/v1\/media\/([a-z][a-z0-9-]{1,39})\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (mediaMatch && request.method === "GET") return media(env,mediaMatch[1],mediaMatch[2],request);
    if (mediaMatch && request.method === "DELETE") return removeMedia(request,env,mediaMatch[1],mediaMatch[2]);
    const visibilityMatch = /^\/v1\/media\/([a-z][a-z0-9-]{1,39})\/([0-9a-f-]{36})\/visibility$/.exec(url.pathname);
    if (visibilityMatch && request.method === "POST") return setVisibility(request,env,visibilityMatch[1],visibilityMatch[2]);
    const variantUpload = /^\/v1\/uploads\/([a-z][a-z0-9-]{1,39})\/([0-9a-f-]{36})\/(w\d{3})$/.exec(url.pathname);
    if (variantUpload && request.method === "PUT" && isVariant(variantUpload[3])) {
      return uploadVariant(request,env,variantUpload[1],variantUpload[2],variantUpload[3]);
    }
    const variantMedia = /^\/v1\/media\/([a-z][a-z0-9-]{1,39})\/([0-9a-f-]{36})\/(w\d{3})$/.exec(url.pathname);
    if (variantMedia && request.method === "GET" && isVariant(variantMedia[3])) {
      return mediaVariant(env,variantMedia[1],variantMedia[2],variantMedia[3],request);
    }
    return fail("NOT_FOUND",404);
  }
};
