# Engineering lessons learned

This file is the default RAIDER failure-memory location for this service.

Record meaningful failures and near misses with:

- context and impact;
- root cause;
- resolution;
- recurrence-prevention guardrail;
- generalized lesson when applicable.

Before risky work that resembles a known incident, search this file first.

## 2026-12-01 — Public/private storage contract drift
The introductory documentation still described public-only media and future deletion, while the Worker already implements Firebase-owned private WebP reads, moderation and deletion. Consumers must distinguish that narrow owner/moderator image flow from a general private document API: trusted-backend upload defaults to public WebP, and PDF is rejected. Correct the source documentation, verify actual route/content-type/authorization behavior before adoption, and require tested authorization, cache revocation and rollout evidence before broadening the capability. No new runtime behavior or deployment is claimed by this documentation correction.

## 2026-12-08 — D1 trigger effects and write acknowledgements
Local GC ordering probe #37 failed after inserting a hold request with an AFTER INSERT protection event. The initial assertion assumed one changed row; D1 reports a total-change count including trigger effects (see Cloudflare D1 API and SQLite total_changes). Confirm the exact scoped committed request and corresponding event rather than treating a raw affected-row count as a business receipt. Check the observed 2/1 counts in the real local runtime, not only SQLite mock adapters. Correction verified by run 48018350835, exact head de15d47cd5b86dc0e01ae9da83b72367088bf98f: applied 2 changes/1 event, pending 1 change/0 events. PR #37 merged 744d6e1; no production impact or authorization.

## 2026-12-08 — Canary script syntax regression
PR #38 local integration failed at parse time (duplicate const wrong in a shared try block). Existing Worker typecheck/tests did not cover executable .mjs canaries. Rename the new variable and add early syntax checking of both affected scripts before dependency installation and integration work. CI run 48019684244; correction verified by run 48020424393 at fece1056b0101248f68336b2cbe44229ab5ff2f1; syntax and complete integration PASS. No production impact.


## 2026-12-09 — Grant binding canary parse regression (#51)
CI 48262985260 passed Worker tests and all three recovery profiles but failed before the D1 upgrade rehearsal: the historical row snapshot and receipt timestamp declared the same block-scoped name `before`. Rename the snapshot to `historicalRows` and add the affected executable to the early syntax check. This repeats the class of #38; every changed executable canary must be included in the fast parse gate before expensive integration campaigns. Qualification of the corrected migration rehearsal remains pending. No production impact.


## 2026-12-09 — Cross-store expiry and late writes (private images)
Design review identified a near miss: D1 expiry and R2 deletion cannot atomically fence a Worker invocation that was already writing. A late R2 write followed by abrupt termination could leave a binary after the registry row was purged. Use immutable per-generation keys, conditional creation, post-write registry recheck and compensation; additionally scan only the dedicated private-image namespace in bounded pages with a durable cursor and an age grace. Delete an orphan only after a successful D1 lookup confirms absence; never interpret a failed lookup as absence. Add synthetic late-orphan, cursor and foreign-prefix regression tests. No production impact; qualification pending.

## 2026-12-09 — Single write-only tenant secret blocks onboarding
Onboarding the `charts` tenant was blocked: `TENANT_CONFIG_JSON` is one unreadable Worker secret, so adding a tenant meant overwriting it and wiping existing tenants (near miss, nothing changed in production). Cause: all tenant credentials in one write-only blob. Resolution: additive `TENANTS_JSON` (non-secret policy, reviewed in PR) plus one `TENANT_SECRET_<NAME>` Worker secret per tenant; the legacy map keeps priority. Guardrail: `signedImages.test.ts` covers shadowing, missing/short/inline secrets and tenant isolation. Lesson: never design a credential store that cannot be extended without being rewritten.
