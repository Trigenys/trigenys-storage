# Durable Relay & Service Continuity — Discovery baseline

Status: PARTIAL, evidence review; no architecture ratification. 2026-12-10. Tracking #55. This document does not authorize provisioning, production rollout or changes to the existing editorial automation.

## Mandate and boundaries

Preserve qualified dossiers after durable admission across Neon/VPS/business-service outages lasting several days. Studio owns editorial task identity and decisions; Insight owns CMS content and publication; Notify owns notification policies; Storage owns bytes, transport receipts and delivery state only. AppFactory owns provisioning/CI. No universal event bus or editorial orchestration in Storage. No new ChatGPT automation. A failed scheduler or unavailable ingress cannot be protected before acceptance; identify that as a distinct failure domain.

## Pinned baseline and evidence

- Storage [e6b95390](https://github.com/Trigenys/trigenys-storage/tree/e6b95390ab019a59ce8e3ec1d1a3ccba89c4c968), complete recursive tree enumeration (104 entries). [Worker CI](https://github.com/Trigenys/trigenys-storage/actions/runs/48495856552) green. Worker entrypoint backend/src/worker.ts, root Node scaffold not production.
- [Provider readbacks and receiver analysis](https://github.com/Trigenys/trigenys-storage/issues/55#issuecomment-7589882231): Storage D1 and R2 bindings, active 15-minute cron, actual deployed version observed; D1 schema contains no relay ledger. 26 Workers, 8 D1, 9 R2, 6 Notify staging queues, 1 Insight DO namespace, zero Workflows. No dedicated Storage staging identified. Production private-document feature binding not observed. Source-to-deployed-commit attestation still pending; CI pass is not deployment equivalence.
- [AppFactory item synchronization](https://github.com/Trigenys/trigenys-storage/actions/runs/48572020387) success; validate, bootstrap and Synchronize GitHub Project item all passed. Board item independent readback remains unavailable.
- Notify [1e1651a7](https://github.com/Trigenys/trigenys-notify/tree/1e1651a79c5e201228e41276adedec4cf5804ecf).
- Studio [550bc1a5](https://github.com/Trigenys/trigenys-studio/tree/550bc1a5490875d9eee70f61e9446b072f3aa8df).
- Insight [cfda986b](https://github.com/EagleFox31/Trigenys-Insight/tree/cfda986b6fd2a66fbb278438cab82af9b5385436).
- AppFactory [167396ff](https://github.com/Trigenys/appfactory/tree/167396ffe2008ff7cd6a997871b1e7f7775d7401).

## Reuse decisions (discovery candidates, not ADRs)

| Capability | Evidence | Disposition |
|---|---|---|
| D1/R2 and Worker | Existing live resources | Adopt subject to tenant isolation, quotas and blast-radius review |
| Private documents | privateDocuments.ts; conditional create, stable scoped identity, verified hash, pending/ready; hosted ST02 21/21 on older module harness | Adapt integrity and receipts; do not reuse PDF-only route |
| Private images | signedImages.ts; immutable object, expiration and orphan sweep | Adapt bounded reconciliation; never apply media expiry to pending relay dossiers |
| Cloudinary migration | migration 0003 and migration.ts; scoped unique source, stable media ID, conditional claim, bounded attempts, stale processing reset | Learn; source URL fetch and unfenced processing reset are inappropriate for ambiguous business delivery |
| Private write admission | migration 0008, privateDocumentWriteAdmission.ts; unresolved in-flight obligation retained | Adapt conservative acknowledgement semantics; general settlement/reconciliation not supplied |
| Generation and protection | migrations 0009/0010, privateDocumentProtection.ts | Learn/Adapt monotonic identity and protection events; GC authority remains separate #32 |
| Backup grants | backupGrantLifecycle.ts, resolver, observation and release qualification; candidate isolated registry entrypoint not production | Learn scoped policy, CAS and audit; no coupling to Restic or its credential stores |
| Worker identity | trusted server-side tenant policies and additive per-tenant secret pattern; Firebase adapter is end-user media-specific | Adapt after proving autonomous ingress and service-to-service auth independent of protected services |
| Notify durable outbox | ADR-002, migration 0010, async-outbox, lease/fencing, bounded capacity, dedup archive, replay audit | Learn/Adapt generic state patterns; no sharing Notify D1/queues or channel policies |
| Studio import and series | unique origin/externalRef, episode lease/fence, transactional completion | Adapt receiver contract; preserve manual workflow and series boundaries |
| Generic relay registry and transport receipt | Not present in observed live D1 | Build only after functional contract and architecture approval |
| Receiver receipt | generic Studio task create commits before replay row; task uniqueness only product/id; random task ID | Adapt/Build transactional business identity + observable receipt, no blind resubmission |

## Existing proof scopes

Storage source inventory inspected targeted runtime modules, migration queue and policy documents; not an exhaustive line-level audit of all files/tests. ST02 hosted canary proves D1/R2 behavior within historical synthetic module harness, not current full HTTP path. Current Worker CI proves its existing gates, not relay.

Notify [ADR-002](https://github.com/Trigenys/trigenys-notify/blob/1e1651a79c5e201228e41276adedec4cf5804ecf/docs/adr-002-async-dispatch.md) defines atomic D1 intake before 202 and reference-only broker messages. [Load resilience](https://github.com/Trigenys/trigenys-notify/blob/1e1651a79c5e201228e41276adedec4cf5804ecf/docs/async-load-resilience.md) documents 300-job local duplicate-reference regression; [native staging execution](https://github.com/Trigenys/trigenys-notify/blob/1e1651a79c5e201228e41276adedec4cf5804ecf/docs/async-native-staging-execution.md) records expired claim -> uncertain rather than resend; [scheduled endurance](https://github.com/Trigenys/trigenys-notify/blob/1e1651a79c5e201228e41276adedec4cf5804ecf/docs/async-scheduled-endurance.md) documents 104 measured synthetic jobs, 28 native invocations, lane maxima 6.441/6.755/63.007 seconds, zero active jobs after drain. Not a real provider delivery SLA or relay proof. [DLQ replay](https://github.com/Trigenys/trigenys-notify/blob/1e1651a79c5e201228e41276adedec4cf5804ecf/docs/async-dlq-replay.md) documents isolated remote transactional rearm without resetting attempts. [Retention](https://github.com/Trigenys/trigenys-notify/blob/1e1651a79c5e201228e41276adedec4cf5804ecf/docs/async-retention.md) protects uncertain metadata but erases terminal payloads in the notification domain. Relay must retain undelivered content even if transport attempts cease. Do not copy policies verbatim.

## Failure boundaries and receiver requirement

Studio generic task create uses an audited business transaction followed by a separate replay row write. See [tasks.ts](https://github.com/Trigenys/trigenys-studio/blob/550bc1a5490875d9eee70f61e9446b072f3aa8df/services/api/src/routes/tasks.ts#L537-L572), [idempotency.ts](https://github.com/Trigenys/trigenys-studio/blob/550bc1a5490875d9eee70f61e9446b072f3aa8df/services/api/src/idempotency.ts), [schema.ts](https://github.com/Trigenys/trigenys-studio/blob/550bc1a5490875d9eee70f61e9446b072f3aa8df/services/api/src/db/schema.ts#L250-L371). No stable producer dossier ID in generic task uniqueness. A receipt must be tied to the same committed business operation; reconcile by stable identity and exact content fingerprint across response loss, actor credential rotation and retry. No production fault injection conducted. Coordinate with Studio #124/#132/#66.

Insight's VPS compose and MCP OAuth docs show distinct VPS runtime and PostgreSQL-backed OAuth token/consent lifecycle. Legacy deployment doc describes Neon; do not infer current DB provider or incident attribution from old docs. Studio Hyperdrive is another database dependency. Independent ingress must not require Studio, Insight or their database to validate each accepted dossier; prove identity service dependency/failure behavior in later phases.

## Incident ledger (source confidence)

- 4 Dec, reported completed after ~16s, zero CMS writes; prompt 86,084 chars: documented in [Studio #124](https://github.com/Trigenys/trigenys-studio/issues/124). Internal cause unknown.
- 9 Dec morning and 10 Dec morning: historical radar reports state no collection or writes, no proven service outage. Distinct from post-admission delivery failure.
- 9 Dec afternoon: historical report records internal tool error at initial inventory, zero draft/revision/cover. Attribution unknown.
- 9 Dec Neon 402 / quota exceedance: reported in prior discovery; primary provider logs not obtained, affected database attribution not established.
- 10 Dec afternoon: live Studio read confirms BEAC dossier in qualifying state, brief contains source references and unqualified CMS dedup. Historical radar report records two Insight list_posts internal failures. Partial degradation, not total Studio outage; no proven loss count.

No dossier can be guaranteed preserved before an independent durable acceptance receipt; no claim that relay fixes scheduler non-execution. In degraded dedup, label unverified and block business production until reconciliation, not source collection.

## Next gates and constraints

01-01 partial: finish detailed source/test review and verify deployed source attestation. 01-02 inventory verified: actual quotas and binding isolation still to qualify. 01-03 reuse candidates documented, not implementation acceptance. 01-04 dependency map partial: confirm auth authority, actual DB provider and ingress connector boundary. 01-05 key gaps identified; review receiver and retention. 01-06 incident ledger partial: raw scheduler/Neon logs unavailable. Automation connector returned action not found; milestone endpoint unavailable; no new milestone or automation. Do not claim phase complete.

Functional engineering must define two distinct acknowledgements (durable transport acceptance vs business commit), payload limits and identity, bounded retries, indefinite uncertain protection, observable delivery backlog, audited replay, no silent expiry of accepted undelivered data. Compare D1-only payload with D1+R2 by demonstrated sizes; existing cron is a candidate, not ratified. Preserve production media, backup, unrelated resources and cost budgets; no new resources until approved. Tests must simulate outages, response loss and concurrent replays on isolated infrastructure, with proof of exactly one business record rather than exactly-once transport.

This documentation-only change does not implement, deploy, create Cloudflare resources or alter automation. No production qualification claimed.


## Third discovery bulk — provider and identity evidence (2026-12-10)

- Neon authenticated project describe: trigenys-insight, 5,501,159,813 bytes public transfer reported for consumption period 2026-12-02T07:29:29Z through 2027-01-01T00:00:00Z; organization darren plan free. [Provider FAQ](https://neon.com/faqs) states 5 GB egress per free project. Metered usage exceeds stated decimal quota by 501,159,813 bytes (~10.02%). Provider operations on 9 Dec include completed availability check and compute lifecycle events, but no raw 402 request or causal attribution retrieved. Confirms historical project quota pressure, not current VPS database configuration or a proven cause for every connector failure.
- [Insight public crawl CI](https://github.com/EagleFox31/Trigenys-Insight/actions/runs/48430533870): 9 Dec 23:27 UTC, ten assertions failed although article endpoints and news sitemap returned HTTP 200. This is separate evidence of degraded content delivery, not proof of total CMS outage or Neon causality.
- Auth [c30b1de3](https://github.com/Trigenys/trigenys-auth/tree/c30b1de383a17f462ee570c5357cc49fda5866e4): deployment design is shared VPS and local PostgreSQL; OIDC contract supports authorization code + PKCE, refresh and machine credentials, but issuance/refresh depend on authority availability. [Studio verifier](https://github.com/Trigenys/trigenys-studio/blob/550bc1a5490875d9eee70f61e9446b072f3aa8df/services/api/src/auth/oidc.ts) uses remote discovery and JWKS, with per-isolate cache; cold start can fail closed when issuer is unavailable. Reusing the same issuer unconditionally would not prove ingress independence for a multi-day VPS outage. Functional constraint: authorize an explicitly scoped producer before acceptance, prove durable ingress auth under issuer outage including cold starts, expiry/revocation and key rotation; no anonymous bypass. Actual production VPS deployment readback still unavailable in this pass.
- PR #56 initially mergeable, draft, one documentation file; its [Project automation PR event](https://github.com/Trigenys/trigenys-storage/actions/runs/48574841506) ended startup_failure with zero jobs. This differs from successful #55 issue-event sync; no root cause established. Docs path excluded from Worker CI by path filter; do not treat absent code CI as green or trigger production deploy. Existing AppFactory #267 is a related tracking candidate, not proven identical cause.
- Automation get still returns 404 Action not found; direct scheduler history unavailable. The observed independent evidence suffices to define failure domains, but does not close raw incident attribution, full code audit, provider quotas or deployed source attestation. Discovery remains partial; functional draft may proceed in parallel without committing architecture.
