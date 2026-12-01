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
