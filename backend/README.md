# Storage Worker v1 — integration contract

This is the **Cloudflare Worker application**. The generated Node HTTP skeleton at the repo root is an AppFactory bootstrap and is not the storage runtime.

## Infrastructure

- Worker: \`trigenys-storage-api\` (provision through the repository's canonical \`.github/workflows/appfactory-infrastructure.yml\`, using AppFactory OIDC)
- R2: private bucket \`trigenys-storage-media\`, binding \`MEDIA_BUCKET\`
- D1: database \`trigenys-storage-registry\`, binding \`DB\`
- D1 migrations: `migrations/0001_media_registry.sql`, `0002_media_variants.sql`, `0003_cloudinary_migration_queue.sql`, `0004_end_user_ownership.sql` (apply in order before deploying the Worker; 0004 is additive and only required by tenants using end-user auth)
- Both D1 and R2 must remain private; **never** attach an R2 public domain.
- Deployments must preserve existing Worker secrets (\`wrangler --keep-vars\`). Missing secrets cause authorization to fail closed.

## Server-only secrets

\`TOKEN_SIGNING_SECRET\` — random 32+ character Worker secret, never copied to browser or source control.

\`TENANT_CONFIG_JSON\` — one Worker secret containing a JSON map with per-tenant **server-only** \`secret\` (32+ characters), optionally \`maxBytes\` and \`allowedOrigins\`. Example *shape*, not a usable credential:

\`\`\`json
{
  "xeption": {
    "secret": "<random value installed both in Worker secret and Xeption's Supabase Edge secrets>",
    "maxBytes": 8388608
  }
}
\`\`\`

Important: the secret is **not** a public application key. Xeption's Supabase Edge Function authenticates to the Worker using its own tenant secret. Adding a tenant requires deliberately rotating/updating the Worker secret and the tenant's trusted backend, not a source-code fork. No secret can be obtained back from this repository.

## API flow

1. The **authenticated Xeption user** asks its **Supabase Edge Function** to authorize a prospective image. Xeption validates user identity, product ownership and authorization; the browser never receives \`X-Tenant-Secret\`.
2. Xeption's Edge Function calls \`POST /v1/uploads/authorize\` over HTTPS, with \`X-Tenant-Secret\`, and a JSON body such as
   \`\`\`json
   {"tenant":"xeption","folder":"products","contentType":"image/webp","maxBytes":4000000}
   \`\`\`
   \`maxBytes\` is the exact maximum accepted for this upload, bounded by the tenant's allowance (8 MiB global cap).
3. The Worker issues \`mediaId\`, \`uploadUrl\`, \`mediaUrl\`, \`token\` and an expiry (3 minutes).
4. The Edge Function returns only the short-lived signed token/paths to the authenticated browser.
5. The browser converts the original image to WebP and calls \`PUT /v1/uploads/xeption/{mediaId}\`, with \`Authorization: Bearer {token}\`, \`Content-Type: image/webp\` and binary content.
6. The Worker validates the token's HMAC, tenant, ID, scope, expiry, WebP container signature and byte size; it claims the D1 ID, writes the private R2 object, and marks the D1 record \`ready\`. Replaying the token after a completed upload returns \`409 TOKEN_ALREADY_USED\`; ask the Edge Function for a fresh intent.
7. Public media is available at \`GET /v1/media/xeption/{mediaId}\` only if D1 says the object is ready and public. Cache can safely be immutable because IDs and object keys are never overwritten.

Error envelope: \`{"error":"MACHINE_READABLE_CODE"}\`, with 4xx for rejected client input/credentials and 503 for storage failures. Requesting the media endpoint returns relative URLs; convert them to absolute URLs using the **configured public Worker origin** at the trusted app boundary.

**Scope:** this preceding trusted-backend flow supports public WebP images. The separate Firebase end-user flow below implements private WebP ownership, authenticated owner/moderator reads, moderation and deletion in source; this is not a generic private document API. PDF/video uploads and trusted-backend private reads with application-defined authorization are not supported by the inspected Worker. Full quota enforcement and production migration completion remain unverified. Do not represent source capabilities as deployed without evidence.

## Existing Xeption media

Keep \`mediaOptimization.ts\` and all Cloudinary URLs untouched during coexistence. New uploads should switch only after the whole token → upload → read flow is proven. Inventory and backfill old assets separately. No destructive changes to Cloudinary.

## Security and RAIDER

- The API does not authenticate end users; **Xeption's trusted backend must check end-user permissions before issuing an upload intent**.
- The Worker authenticates the tenant secret and issues an HMAC token; token generation is never exposed directly to the browser without Xeption's backend.
- Browser upload is single-purpose and has no permission to select arbitrary R2 keys.
- Cross-tenant public access is intentionally possible for **public** media URLs, but a media ID cannot be used with a different tenant segment.
- Rate limiting, per-tenant quota enforcement and automated orphan reconciliation are follow-up hardening tasks before general availability.
- Use project RAIDER acceptance checklist, scoped CI, a reviewed migration and a Cloudflare health + signed-upload smoke test before enabling Xeption traffic.

## Local checks

\`\`\`bash
cd backend
npm install
npm run check
npx wrangler deploy --config wrangler.production.jsonc --dry-run
\`\`\`

## Cloudflare Workers Cache (edge-fronting, not Cache API)

Public `GET /v1/media/{tenant}/{id}` responses use `Cache-Control: public, max-age=31536000, immutable`. The production Wrangler configuration enables `cache.enabled=true`, which enables **Workers Cache** in front of the Worker on `workers.dev` as well as custom domains. On a `HIT`, the Worker does not run and neither R2 nor D1 is queried. On a `MISS`, it runs and the image is cached. The cache is tiered and tied to Worker version by default; we deliberately do **not** enable cross-version caching. The cache key includes path and query, so new clients must not append arbitrary cache-busting parameters.

The service adds `Cache-Tag` values `trigenys-storage`, `tenant-{tenant}` and `media-{tenant}-{id}` to support scoped invalidation before future deletion or privacy changes. The existing delete/visibility endpoints do not by themselves prove cache revocation; a production revocation workflow **must purge the relevant edge cache** (and consider browser caches, which may retain public immutable copies). Any media that may need revocation must never be served as immutable public content.

Security: /health, authorization errors, missing media and all JSON API responses explicitly use `Cache-Control: no-store`; POST/PUT cannot be cached by Workers Cache. Never return private or authenticated images with public cache headers. Do not use `caches.default` here: it only reduces backend reads, not Worker invocations, and is region-local rather than tiered.

Smoke test **with a real public uploaded image URL** from two separate uncached HTTP clients: request it twice (avoid request `Authorization` headers), inspect `Cf-Cache-Status` for `MISS` then `HIT`, and confirm no stale/private content is served. `HEAD` can populate the cache, but a successful GET on a fresh media URL is the stronger end-to-end test. Treat no header / `BYPASS` as unverified; note that first requests to different versions or cache keys may be `MISS`.

Cloudflare documentation: https://developers.cloudflare.com/workers/cache/ ; requires Wrangler >=4.69.0. Cache hits also reduce paid Worker invocations; this is different from the low-level Cache API.

## Resized variants (`w320`, `w800`)

The Worker never resizes. After uploading the original, the client may upload smaller WebP renditions with the **same token** (within its lifetime):
`PUT /v1/uploads/{tenant}/{id}/w320` and `/w800`. Each rendition is accepted once (409 afterwards, or before the original is ready).
`GET /v1/media/{tenant}/{id}/w320` serves the rendition immutably; when it does not exist (older media, failed upload, unmigrated registry) it serves the original with `max-age=300`, so variant URLs are always safe to emit.


## End-user tenants (Firebase Authentication)

For applications without a trusted backend (static Firebase Hosting sites), a tenant may authenticate its **end users** directly with Firebase ID tokens instead of a server secret. Configured per tenant in `TENANT_CONFIG_JSON`, no fork:

```json
{
  "loveink": {
    "auth": {
      "type": "firebase",
      "projectId": "love-ink",
      "requireVerifiedEmail": false,
      "roles": { "document": "utilisateurs/{uid}", "field": "role", "moderator": ["moderateur", "censeur"] }
    },
    "uploadVisibility": "private",
    "maxPendingPerSubject": 20,
    "publicCacheControl": "public, max-age=86400",
    "maxBytes": 1500000
  }
}
```

- `POST /v1/uploads/authorize` with `Authorization: Bearer <Firebase ID token>`. The token is verified (RS256, Google key set, issuer `https://securetoken.google.com/<projectId>`, audience, expiry, subject; verified e-mail unless `requireVerifiedEmail: false`). A request carrying `X-Tenant-Secret` always uses the secret path and is never downgraded.
- Uploads are **private** and owned by the token subject (`owner_subject`) until a moderator publishes them. `maxPendingPerSubject` (default 20) caps private media per user (`429 PENDING_LIMIT_REACHED`).
- `GET /v1/media/{tenant}/{id}[/w320|/w800]` with a bearer token serves private media to its owner or a moderator, `Cache-Control: private, no-store`. Anyone else gets `404`.
- `POST /v1/media/{tenant}/{id}/visibility` `{"visibility":"public"|"private"}` — moderators only, idempotent.
- `DELETE /v1/media/{tenant}/{id}` — owner or moderator, idempotent (`204`); removes the original and its variants from R2.
- Moderator check: the role document is read from Firestore **with the caller's own token**, so the tenant's Firestore security rules apply; the Worker holds no Google credential. Any failure means "not a moderator".
- Cache caveat: published media are cached with `publicCacheControl` (bounded, e.g. 24 h). A withdrawn or deleted public image may stay in edge/browser caches until it expires; purge by tag would require a Cloudflare API token (future work).

Firebase tenants hold no secret, so they can also be declared in the non-secret Worker variable `END_USER_TENANTS_JSON` (versioned in `wrangler.production.jsonc`, same shape). Entries there are ignored if they contain `secret`, lack a valid `auth` block, or reuse a tenant name from `TENANT_CONFIG_JSON`, so secret tenants can never be overridden or downgraded.

## Private generated PDF API — candidate
See [ST-02 private document contract](docs/private-documents-v1.md). Separate server-only opt-in route and additive migration 0005; the earlier trusted-backend public WebP and Firebase contracts remain unchanged. Not deployed/validated; arbitrary user uploads, deletion and quota enforcement remain outside this increment.
