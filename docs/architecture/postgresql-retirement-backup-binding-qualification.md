# Final targeted recovery qualification — approved backup provenance

Review Candidate — Not Approved. Issue75; owner Yehudit-Miryam.

Qualified Xnode code `35a55632aaf72a726c8f47293856d238a260c5d2`; SDK archive SHA-256
`65e38745d95668761c1e3c0c249d762171e8f859490fe38a36aa3e3a5c38bf9c`.
The only native production change is PostgreSQLSourceRetirement: require complete
authenticated backup origin for v4 retirement, store it atomically in existing
immutable JSON metadata, and enforce exact matching at selection and positive
restart verification. All v1–v4 migration/DDL/checksum bytes are unchanged. v3
retirement callers retain their contract; unbound Draft-v4 retirement fails closed.

Real PostgreSQL reproduced A → valid same-owner/epoch financial transaction → B
→ retire using B → A writing even after restart, before changes (0/1/0). The
corrected sealed consumer refuses A and admits/writes/restarts B while retaining
its financial transaction (1/0/0). Native v4 focused matrix: 15/0/0, covering
independent backup UUID/archive binding on restart and the previous concurrency,
migration, authority and uncertain-outcome safeguards. Four full source/installed
SDK lanes on Node22.23.1 / Node24.22.3 each pass 420/0/1. Only skip: the accepted
surrogate SQLite parity deferral. Affected installed Router matrix: 39/0/0.

All 295 compiled/installed SDK identities and both public-type consumer checks
pass. PG17.12/pg8.23.1, existing SQLite pins and D1–D4/E2/P1/P2 remain unchanged.
Prior broad SQLite 504/0/0 evidence is explicitly reused for unchanged SQLite code;
final direct SQLite/SDK lanes run anew. No publication, production/live changes,
paid calls, merge, closure or #76. The owned disposable cluster was cleaned/stopped.

[Complete code/artifact/test/log/cleanup receipt](https://github.com/AimeVerse/xai-router/blob/codex/issue-75-postgresql-router-integration/docs/postgresql-retirement-backup-binding-qualification.md)
and its JSON record the exact reviewed/fixed identities and actual evidence.
Final documentation-only PR heads belong in the Issue75 HANDOFF. Independent
review and explicit owner acceptance are pending. Original-source availability
remains required for positive restart verification; no new recovery feature.
