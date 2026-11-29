# Issue #75 — durable restored-target selection (proposed v4)

**Architecture approved; implementation/qualification review pending.**
Owner implementation approval: [7255887467](https://github.com/AimeVerse/aime-operations/issues/75#issuecomment-7255887467), followed by the owner's complete English reaffirmation in the execution conversation. The original proposal below is retained as decision provenance. Approval permits implementation/testing, not acceptance, merge or live migration.
Accountable owner: Yehudit-Miryam. Date: 2026-11-29.
This is the generic Xpell companion decision, not a migration implementation.
No DDL, migration checksum, package, business record or production installation
has been changed by this proposal.

## Evidence and approval boundary

The owner requested reproduction on Xnode PR #4
`c64a671387c0fbed2228d229cb8a8cd1d36e8571` and Router PR #33
`5d13f6de16f31d9f8e2e1dda475773da80f1966c`.
Real PostgreSQL reproduced two writable restored databases from one authenticated
backup, including concurrent startup and independent process restarts.
Retirement of the original was effective; it did not select between its copies.

`PostgreSQLSourceRetirement.ts` records only original-source provenance in its
opaque proof. `verifyPostgreSQLSourceRetirement` and
`assertPostgreSQLSourceRetired` verify retirement without a target argument.
`PostgreSQLSchema.ts` v3 has a local `ep_fence` owner/epoch/barrier, not a
cross-database admission record. Its physical-table inventory rejects unknown
metadata. Each database has its own advisory-lock and fencing domain.
Router's authenticated local restore marker cannot arbitrate between databases.

The approved Option A explicitly requires returning for owner review if a new
metadata migration or different authority model is needed. The current review
instruction permits returning this precise decision rather than implementing
unapproved authority. Existing v1–v3 bytes/checksums must remain unchanged.

## Recommended decision: v4 metadata and native target-bound admission

Approve the following bounded extension of D3. Proposed physical names are
`ep_store_instance` and `ep_restore_admission`; they are not existing APIs.

| Record | Required contents and invariants |
| --- | --- |
| Local physical incarnation | One row tied to `ep_store.store_id`; a native-generated installation UUID, current lifecycle, and immutable restore-origin provenance when applicable. A native empty-target restore replaces the copied incarnation with a fresh target incarnation before granting business-write authority. Business rows and the logical store UUID remain unchanged. |
| Canonical source admission | One selection slot per business-store UUID at the authenticated original source. It binds the retired physical source and retirement epoch to either no selected target or one complete selected-target identity. It also retains backup provenance and protocol version. Selection is not keyed only by backup ID, process, work folder or owner UUID. |
| Selected physical target | Exact trusted endpoint/TLS identity, actual database/schema identities, new target-incarnation UUID, logical store UUID and inventory. Store the complete identity fields; a fingerprint may index/check them but cannot replace exact identity comparison. |

The canonical selection record is read at the actual authenticated retired
source, never at the restored copy of that table. Copies of source metadata
cannot become independent selection authorities. Endpoint aliases cannot
substitute for the approved physical source/target. Target identity must be
observed by the native issuer through the trusted connection and genuine
empty-target restore receipt, not accepted from a caller assertion.

### Protocol and failure boundaries

1. Explicit maintenance initializes/migrates qualified PostgreSQL stores to v4.
   Normal startup does not migrate or repair. Fresh ordinary stores are active;
   restored stores enter durable quarantine before qualified write grants.
2. Router verifies complete business integrity and the same zero-unresolved
   prerequisites as initial restored admission, under retained genuine source
   ownership and write quiescence. It verifies the authenticated backup still
   exactly matches the source snapshot. Failure leaves the source usable and
   all obligations intact; no settlement, hold deletion or external replay.
3. The existing source-retirement barrier and durable privilege withdrawal
   remain mandatory. A source-side selection slot is retained durably after
   retirement. No admitted target is inferred from retirement alone.
4. After complete target physical/business qualification, an explicitly
   maintenance-authorized native operation locks that one source selection row
   and atomically selects the fully observed target if unselected. Repeating
   the exact same selection is idempotent. A different target is refused.
   A confirmed selection plus independent readback is required before issuing
   target-bound admission capability or enabling business-write authority.
   Selection is an explicit maintenance/admission command; ordinary Router
   startup only verifies an existing selection and never silently chooses one.
5. Target-side provisioning, native ownership issuance and Router admission
   must consume the genuine target-bound proof. Quarantine qualification may
   use a restricted native read/guard context; it must not receive an ordinary
   business-write owner before selection. Ordinary CRUD and EntityLocalUnit
   writes retain their existing epoch/barrier protection after admission.
6. A lost selection COMMIT reply is uncertain. Read the durable source record
   using its complete source/target identity; never blindly resubmit a different
   selection, infer rollback, expire a selection or admit while unavailable.
   Interruption between source selection and target admission may temporarily
   leave zero writers. It must never permit two; the same target may reconcile
   and finish the interrupted admission after verification.
7. Every target process restart revalidates its current physical incarnation
   against the canonical selected target and verifies source retirement.
   Unavailable source means no new write authority. A local qualified marker
   alone remains insufficient. No automatic target replacement or source
   re-admission is provided; either needs separate owner authorization and a
   newly reviewed protocol. Multi-generation replacement/HA is not claimed.

### Authority and migration safeguards

Keep the existing explicit maintenance authority as the selection operator;
do not introduce an external service or unrestricted SQL/client API. Runtime,
ordinary ownership and backup roles cannot nominate, clear, overwrite, delete
or grant selection records. Define narrowly scoped verification reads and
check table/column/function ACLs, ownership and inheritance. Uncooperative
DBAs remain outside the existing qualified-role envelope, not a new exclusion.
Verification authority is read-only; it does not inherit the maintenance
operator's selection permission. Any additional verification role and grants
must be included in the reviewed v4 ACL inventory before implementation.

The v3-to-v4 migration must be additive, versioned and transactional under
exclusive maintenance/quiescence. Check the exact v3 ledger, physical schema,
identity and privileges first. Add logged tables, singleton/identity/lifecycle
constraints, immutable-selection enforcement and reviewed v4 fingerprints and
checksum. Reject partial/foreign/incompatible state. A pre-COMMIT failure
leaves v3 intact; an uncertain migration outcome requires inspection, not an
automatic retry or downgrade. No destructive down migration is authorized.

Existing v3 consumers keep their accepted contract; the new Router recovery
profile explicitly requires qualified v4. Preserve P1/P2 value, Hash, unit,
receipt, capacity and fencing semantics; D1's 18-entity inventory, D2, D4, E2
and SQLite behavior remain unchanged. The framework metadata is not an added
business entity. PostgreSQL 17.12, pg 8.23.1, Router Node22.23.1 and SQLite pins
remain fixed. Future artifacts are source-built and pinned, never published.

## Proposed file scope and acceptance

Xnode: PostgreSQLSchema/Runtime/Ownership/SourceRetirement/NativeBackup,
public declarations where required, and real migration/restore/role tests.
Router: PostgreSQLBackup, PostgreSQLComposition, PostgreSQLBusinessStore,
native maintenance CLI, configuration/version validation, source-built fixture
provenance, recovery tests and operational documentation. Business financial
rules and SQLite implementation are not rewritten.

Required real PostgreSQL tests: two separately authorized targets from the
same backup; distinct backups for the same store; simultaneous selection;
same-target idempotence; different-target refusal; process restarts; stale or
copied target incarnation; wrong source/endpoint/schema; actual permitted and
refused writes; death before/after selection COMMIT; lost COMMIT reply;
selection committed but target not admitted; unavailable canonical source;
partial migration and tampered protection/ACLs; unresolved financial state
before retirement with unchanged holds/ledger and a usable source. Repeat
affected P1/P2, Router business/backup/failure and SQLite regression lanes.

## Exact owner approval requested

Authorize this additive v4 metadata, canonical source-side immutable selection,
native target-incarnation/proof and write-issuance gate, including the retained
online original-source verification dependency and the explicit maintenance
selection authority. Authorize implementation/tests in existing #75 Drafts
targeting their project integration branches. No migration, authority extension
or implementation is authorized by this document alone. Financial retirement
prechecks reuse existing Router qualification and require no separate financial
policy change. No merge, closure, #76, production migration/retirement, live
service change, deployment, publication or paid request is requested.
