# Repository grant lifecycle — internal foundation

Refs #23 and Trigenys/appfactory#228. Additive D1 schema 0007 and internal persistence primitives only. No route, migration deployment or change to the legacy Restic authorizer. The CAS transitions preserve transport verifier and quotas, cap renewal at 30 days, record an atomic per-scope audit and retain terminal revocation tombstones. The approval ID is an audit correlation, not authentication. Tests exercise isolated SQLite fixtures, stale versions, duplicate verifier rejection, atomic rollback and terminal revocation.

Next gate: trusted inventory/adoption, cross-legacy verifier uniqueness and a single authoritative resolver with no legacy fallback after adoption or revocation. Verify current deployment and complete grant inventory before cutover. Do not allow callers to select provider coordinates or import credentials; use AppFactory exact OIDC workflow contracts plus independently authorized approval. A live migration must be reviewed and a canary qualified; this PR does not renew any grant. No paid resources or new backup transport.

## Candidate resolver and CI review

The internal candidate resolver now uses the existing grant validator, verifies complete legacy inventory and cross-source credential uniqueness, adopts only an exact currently active append-only legacy grant, and denies legacy fallback on revoked/expired rows, missing declared managed scopes or database errors. It is not wired to production authorization. Expired grants require separately approved reauthorization. A rollback to legacy-only code after adoption/revocation is unsafe and must be blocked by the deployment gate. No live cutover.

CI 47153465229: typecheck/unit tests and resource guard succeeded; existing multi-file recovery canary reached its 180s deadline after the prior shared-client success. Cause not established; isolated fixture request budget explicitly set to 240/min (existing hard ceiling, production defaults unchanged), non-secret phase markers and bounded negative dump checks added. Retry is required; do not claim a green canary until observed.
