# Durable Relay — Functional Engineering candidate (02-01 to 02-06)

Status: DRAFT, parallel preparation while discovery #55 remains partial. No architecture decision, resource creation, rollout or change to scheduled radar authorized. Numerical limits are provisional qualification inputs, not an SLA.

## 02-01 — Use cases and boundaries

UC-01 Producer submits a qualified documentary dossier and receives a durable transport receipt even if Studio/Insight/Neon/VPS is unavailable.
UC-02 Producer loses receipt: look up stable scoped dossier identity; repeat the identical submission only after reconciliation as appropriate.
UC-03 Storage delivers to the registered receiver when available; the receiver applies its own business validation and creates or identifies one authoritative record.
UC-04 Operator observes backlog, uncertain deliveries and terminal transport failures without exposing dossier contents to unauthorized callers.
UC-05 Authorized operator reconciles/rearms an existing dossier after service restoration. Replays never create a new logical identity.
UC-06 In degraded CMS deduplication, continue collection with explicit unverified flag; Studio must enforce publication/production gate before proceeding.
UC-07 Independently verify producer/receiver authorization under issuer or protected-service outage. No fail-open.
Non-goals: general-purpose event bus, arbitrary destinations, CMS publication, task approval, editorial scheduling, provider failover for ChatGPT itself, cross-tenant search.

## 02-02 — Logical contracts (transport agnostic)

Deposit envelope: schema version, producer identity (derived from authentication), tenant/product scope (authorized), registered destination and operation type, stable dossier ID, canonical payload fingerprint (algorithm versioned), source observation timestamp, correlation ID, structured payload. Radar payload retains title/angle, sources and provenance, qualification status, CMS dedup status and relevant evidence. Correlation IDs and attempt IDs are not logical identities. No bearer credentials or arbitrary callback URLs in envelope. Payload limits and representation chosen after sample measurement.

Durable receipt: scoped dossier ID, fingerprint, accepted-at, stable receipt ID and transport state. Acknowledgement must follow successful durable commit; identical deposit returns the same receipt, altered bytes under same logical identity conflict. Failed validation/capacity/auth does not count as accepted. For ambiguous receipt, distinguish unavailable from authoritative absence. Query by identity must not rely on destination service.

Business receipt: receiver's authoritative record identity, matching dossier identity and fingerprint, result and committed-at. Receipt and business effect must be atomic or equivalent proven transactionally. A transport acceptance does not imply a Studio task, a business receipt does not imply CMS publication. Invalid or incompatible dossier returns a classified rejection without losing accepted bytes.

## 02-03 — Lifecycle and invariants

Conceptual states: ACCEPTED, READY, DELIVERING, RETRY_WAIT, UNCERTAIN, DELIVERED, PARKED. Admission and readiness may collapse into one atomic state in implementation. DELIVERING holds a bounded exclusive claim; an expired claim becomes UNCERTAIN unless non-delivery is positively established. RETRY_WAIT is only for proven retryable non-acceptance; ambiguous responses use UNCERTAIN. Reconciliation may yield DELIVERED, RETRY_WAIT (authoritative non-application), or remain UNCERTAIN. PARKED retains the dossier when policy stops automatic delivery; explicit authorized replay reuses identity and normal claim flow. No transition from DELIVERED to a new business write. Every state change is auditable; stale ownership cannot settle a newer attempt. No silent discard of accepted undelivered content.

## 02-04 — Recovery, retention and replay

Bounded retries/backoff and fair resource budgets per product/destination. A circuit breaker pauses failing destinations without pausing unrelated intake. Distinguish temporary outage, permanent business rejection, unknown outcome and authorization failure. Accepted undelivered or uncertain dossiers retain content until reconciled and resolved; retention/erasure exceptions require explicit authorized policy with audit, not a timer or silent terminal cleanup. Successful delivery permits separate retention policy; compact dedup evidence must outlive allowed replay horizon. Enforce admission capacity before acknowledgement; expose capacity refusal and backlog age. Replays never reset evidence or attempts silently. No mandatory R2 or queue choice at this stage.

## 02-05 — Guarantees

Durable acceptance with zero accepted-dossier loss in scoped outage tests; delivery at least once under recovery and valid authorization, exactly one logical business effect under repeated delivery. No claim of exactly-once transport or unconditional liveness. Stable identity across credential rotation and retry, scope isolation, fingerprint conflict detection, independent status lookup, authoritative reconciliation before resubmission after uncertainty, bounded concurrency and observable backlog. Explicitly document correlated Cloudflare outage and pre-admission failure outside current guarantee.

## 02-06 — MVP acceptance matrix (candidate)

AC-01 healthy end-to-end: one durable transport receipt, one Studio record, one matching business receipt.
AC-02 Neon unavailable: independent ingress and status lookup remain available; accepted content remains intact.
AC-03 VPS + Studio + identity issuer unavailable: ingress with valid authorized producer remains independently usable, including cold start; no permission bypass; verify delivery after restoration.
AC-04 multi-day outage: candidate seven-day simulated-clock test plus representative hosted persistence evidence; exact outage target to ratify. No accepted record lost or expired while pending.
AC-05 ingress response loss after commit: same logical ID yields same receipt, changed payload rejected.
AC-06 receiver response loss after commit: reconcile one authoritative record; no duplicate.
AC-07 parallel same-dossier attempts and stale owner: one logical result and fenced settlement.
AC-08 persistent failure: park, retain, observe, authorize replay, reconcile. No automatic payload deletion.
AC-09 cross-tenant/destination authorization and revocation tests: deny unauthorized actions; no content leakage.
AC-10 unavailable CMS dedup: dossier retained with unverified marker; production/publication blocked until required checks.
AC-11 operational counters: accepted, delivered, pending, uncertain, parked, oldest pending, retry age; no sensitive payload logging.
AC-12 costs: measure marginal Worker/DB/object/scheduler operation counts on a representative workload, plus outage backlog; compare existing headroom before provisioning.
AC-13 non-regression: existing media, backup, private documents and Studio editorial contracts remain unchanged; AppFactory scoped CI and isolated staging evidence.
AC-14 no new automation: existing radar integration only, after contract and authorization qualification.

Open decisions: exact producer onboarding/credential lifecycle and revocation; payload sample/maximum sizes; supported destinations and versioning; retention after confirmed business receipt; backlog budget and outage duration target; concrete delivery latency objective; operational ownership and escalation. These are not silently ratified. Architecture comparison is phase 03; tests and deployment are later phases.
