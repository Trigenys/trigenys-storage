# Durable Relay — Architecture & FinOps candidate

Status: PROPOSED, not ratified. 2026-12-10. Tracking #55, PR #56. No resource provisioning, runtime modification, or automation change. Architecture analysis may proceed in parallel; the outstanding Phase 01/02 gates remain explicit.

## 03-01 — Evidence and alternatives

Current provider readbacks: Storage D1 trigenys-storage-registry file_size 753,664 bytes (13 application tables reported); R2 Standard WEUR; active version 05ca7d21-8356-4dae-8416-c4f1c9a3cbb7 metadata source wrangler and triggered_by secret, no Git commit attestation. Do not equate the green baseline with deployed code. Cloudflare account subscriptions read refused 403 (billing:read missing). Actual plan and account-day consumption unknown. Published Free limits are conditional planning bounds, not verified account headroom.

Real Studio sampling: five currently qualifying Insight tasks, one Radar title. UTF-8 byte lengths of JSON projection (title, brief, productId, type): 999, 1260, 2401, 2511, 2943 bytes; median 2401. No content exported, no full dossier attachments or canonical envelope measured. Small nonrepresentative sample, not a population percentile.

| Option | Evaluation | Decision candidate |
|---|---|---|
| Existing Worker + D1 + existing cron | One transactional source for compact payload, receipt and delivery state; indexed observation; no new resource; account-wide D1 quotas and shared media blast radius | Preferred for compact MVP, pending benchmark |
| D1 + R2 | Supports large payload and evidence files; extra cross-store admission/reconciliation, integrity and GC obligations | Defer until attachment/size or capacity evidence |
| Queues as authority | Free retention 24h; paid max 14d; at-least-once transport not business receipt | Reject as sole durable authority |
| D1 + Queues | Reference-only wakeups, broker retry and isolation; additional queue management, retention and dual-system reconciliation | Defer until existing cron latency/throughput insufficient |
| Durable Objects | Per-identity coordination and SQLite persistence, alarms; extra namespace, routing and state ownership | Defer pending measured contention/fairness problem |
| Workflows | Durable step orchestration; completed instance retention 3d Free, configurable up to 30d Paid; unnecessary business orchestration risk | Defer; never sole dossier archive |
| Independent new Worker or D1 | Stronger resource isolation but new resources/operational cost; not a new domain service | Escalation candidate if shared Worker/DB cannot protect existing clients |

Provider references checked 2026-12-10: [D1 limits](https://developers.cloudflare.com/d1/platform/limits/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [Queues limits](https://developers.cloudflare.com/queues/platform/limits/), [Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/), [DO limits](https://developers.cloudflare.com/durable-objects/platform/limits/), [R2 pricing](https://developers.cloudflare.com/r2/pricing/). Free D1: 500 MB/database, 5 GB/account, 10 databases, 2,000,000 bytes per row/string/BLOB, 50 queries per invocation, 5M rows read/day, 100k rows written/day, 7d Time Travel. Free Workers: 100k requests/day, 10ms CPU, 5 cron triggers/account. Existing 8 D1 databases and five observed cron triggers; confirm plan, all triggers, and real usage before approval. Free D1 quota exhaustion causes failed queries; admission must fail honestly before acceptance, never acknowledge lost data.

## 03-02 — Minimal candidate and rejection gates

Keep producer ingress, durable receipt, logical payload and delivery ledger in Storage's existing service. Candidate payload cap 64 KiB canonical UTF-8 (including envelope), not a provider limit or final decision; sample full actual dossiers before ratification. No arbitrary URLs, binary attachments or publication commands in MVP. Existing cron wakes a bounded dispatcher; authenticated manual observation/replay separate. Studio owns transactional receipt, business record and editorial gates. No use of Notify's storage or queues. Preserve old Storage contracts and existing scheduled media maintenance. Separate feature flag, failure isolation and bounded budgets; ensure a relay error cannot stop existing jobs. Scheduled processing must survive cold starts and missed ticks; 15-min cadence is not a guaranteed delivery deadline. No background work beyond supported runtime lifetime.

Reject shared design if measured CPU, daily budget, shared-db contention, recovery isolation or auth independence cannot meet acceptance. R2 remains an extension rather than prerequisite. Storage must remain able to observe all accepted content even if Studio fails; correlated Cloudflare failure and exhausted account quotas are residual boundaries.

## 03-03/04 — Authorization and isolation requirements

Producer identity and authorized tenant/product/destination fixed by server-owned policy, not caller assertions. Scope authentication separately from business receiver identity. Reuse an existing independently qualified auth capability if available; current Studio OIDC requires VPS issuer discovery/JWKS on cold starts, so cannot simply declare outage independence. Evaluate ingress-specific scoped credentials or independent identity verification with explicit expiry/revocation/rotation and custody; preserve fail-closed behavior and platform authorization. Do not enable a parallel authority without owner review. Integration must prove ChatGPT scheduled execution can actually invoke this endpoint through a configured supported connector while Studio/Insight connectors fail. No assumption that connector management API or a generic internet fetch can perform authenticated write. No secrets in dossiers, URLs, logs or prompts. No cross-tenant enumeration, arbitrary dispatch or automatic publication. Storage and Studio credentials distinct.

## 03-05/06 — Reliability and security design review

Threat/failure categories: unauthorized ingress, scope confusion, replay/content mismatch, unbounded payload/backlog, cross-product starvation, compromised credential, partial response and stale ownership, correlated provider outage, failed scheduler, restore regression. Require evidence for each corresponding control: default deny, scoped identity and fingerprint, limits before durable ack, fair bounded processing, revocation, transactional receiver reconciliation, immutable audit, recovery and operational escalation. No unapproved production probing.

Recovery: transport accept only after durable commit; unknown receipt lookup on primary/authoritative state; receiver reconciliation first after ambiguous delivery. Do not infer not-found from failed queries or stale replicas. Delivery failure never deletes accepted content. A full D1 restore can roll back unrelated media and already-issued receipts: not a routine relay recovery mechanism; require explicit scoped recovery plan, independent evidence of accepted identities and reconciliation with destination. Seven-day Time Travel is not a seven-day retention limit or a cross-provider backup. Backup policy and recovery point objective require separate review. No unconditional zero-loss claim across a Cloudflare-wide incident.

## 03-07 — FinOps envelope (scenario, not measured billing)

Assumption: 3 dossiers/day baseline, 30/day stress; 30-day month, 7-day outage; illustrative 8 KiB average complete canonical payload, 64 KiB candidate cap, excluding indexes/audit/page overhead. No automatic purge of undelivered content.

- 90 / 900 dossiers/month.
- 21 / 210 pending during seven-day outage.
- Monthly raw payload 720 KiB / 7,200 KiB (~7.03 MiB); at full cap 5,760 KiB / 57,600 KiB (56.25 MiB).
- Outage raw payload 168 KiB / 1,680 KiB (~1.64 MiB); at cap 1,344 KiB / 13,440 KiB (~13.13 MiB).
- Existing 15-min cron: 96 ticks/day, 2,880/30 days; incremental cron triggers 0, not incremental execution time 0. Budget provisional 2 indexed reads/tick while idle; 192 reads/day only if query plan and actual meta confirm this. Illustrative 20 read + 20 written rows per dossier, including attempt/audit/index budget: 60/600 each per day before extra outage retries; must replace with measured per-query meta. Model bounded backlog retry separately (e.g. 210 due jobs x observed actual operation cost, not repeated full scans). 
- No paid upgrade assumed. Potential zero marginal invoice ONLY if real subscription and shared account usage fit included tiers. Billing permission missing and account aggregate row/CPU telemetry not available in current readback. Do not claim cost zero or service-level guarantee. 
- Measure per-lane CPU and D1 meta in isolated qualification, including existing cron operations, idle/outage/recovery, admission and receiver load. Require sufficient headroom for existing media, backups and other account workloads. Determine admission high-water mark with operator escalation rather than purge. Validate cap, retention after receipt, and outage target with owner.

## Remaining gates

01-01 full line-level source/test review and source deployment attestation incomplete; 01-02 resource inventory and D1 size verified, actual plan/usage unverified; 01-06 raw scheduler/HTTP 402 logs unavailable. 02 functional contract proposed, pending owner ratification and actual envelope sample. 03-01 comparison complete as candidate; 03-02..07 design inputs only, not implementation or security approval. No new resource, production change or new automation. No final ADR until evidence and authorization gates pass.
