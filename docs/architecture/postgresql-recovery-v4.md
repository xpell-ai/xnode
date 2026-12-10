# Native PostgreSQL recovery v4 — Issue #75

Architecture approved by Yehudit-Miryam; implementation remains a review candidate.
See `postgresql-restore-admission-v4-decision.md` and owner approval on Issue #75.
Scoped qualification is complete; exact artifacts, test results and remaining
limitations are in [the v4 receipt](postgresql-recovery-v4-qualification.md).
The final targeted approved-backup correction and current qualification are in
[the backup-binding receipt](postgresql-retirement-backup-binding-qualification.md).
No existing store is migrated by startup. Only disposable synthetic stores are
authorized for this task. No source re-admission, target replacement, HA or
multi-generation replacement protocol is supplied.

## Metadata and explicit operations

The additive `migratePostgreSQLStore` 3-to-4 operation requires
`_authorize_recovery_migration:true`, the qualified `_owner_role`, exact v3
identity/inventory/ledger/physical schema and maintenance authority. An existing
owner also supplies its genuine `_owner` and `_pause`; the exclusive fence-row
barrier drains qualified transactions. A fresh zero-epoch store acquires the
native owner advisory lock transactionally. Success or uncertain COMMIT revokes
the old v3 context. Close it explicitly before controlled v4 startup. A failed
pre-COMMIT migration rolls back without changing v3. Never retry an uncertain
migration without reading its exact version/ledger. v1–v3 DDL/checksums are unchanged.

Logged `ep_store_instance` holds one logical store UUID, native physical
incarnation, lifecycle and canonical restore origin. Logged
`ep_restore_admission` holds one selection slot, source incarnation, immutable
original source anchor/retirement epoch and a complete selected physical target
plus backup provenance. Singleton checks/primary keys, lifecycle constraints,
immutable update/delete/truncate triggers and reviewed fingerprints protect the
metadata. Disabled/replica/always triggers, unlogged tables, missing constraints
and non-maintenance metadata writes fail verification.

Original-source retirement records the exact approved backup origin and retirement
epoch in the same transaction as epoch advance and qualified privilege
withdrawal. The existing immutable `source_anchor` JSON slot contains the complete
`PostgreSQLRestoreOrigin`: source anchor, backup UUID and plaintext native-archive
SHA-256. Native v4 retirement requires `_origin`, obtained by the consumer from
its authenticated, financially qualified backup. There is no DDL/checksum change
or v5 migration; v3 retirement consumers retain their existing contract.

Selection and positive restart verification compare this complete retirement
origin with the restored target's native origin, independently of its selected
target/provenance record. An earlier backup from the same owner/epoch cannot
substitute for the backup qualified for retirement. A prior unbound Draft-v4
retirement fails closed; normal startup never repairs or rebinds it. The source
remains unusable for business writes. Retirement does not select a target.

`provisionPostgreSQLRestoredRoles` consumes a genuine one-shot native empty-target
restore receipt and `_origin` (source anchor, backup UUID, native archive SHA-256).
It checks the restored source incarnation/owner epoch and mints a new physical
incarnation, resetting copied selection metadata. The resulting lifecycle is
`quarantined`: business tables receive SELECT only. Native ownership may issue
only `_restore_verification_only:true` contexts with a completely read-only
entity policy. Their SERIALIZABLE guard units do not request UPDATE row locks;
the target has no qualified business writer. Normal units/locking are unchanged.

`provisionPostgreSQLVerificationRole` grants only metadata SELECT and schema
USAGE to a distinct nonprivileged role. It has no business SELECT, mutation,
ownership issuance or selection authority. Backup and runtime credentials cannot
substitute for this least-privilege restart verifier. Credentials remain trusted
environment references and are not embedded in metadata or receipts.

## Atomic target selection and write admission

`selectPostgreSQLRestoreTarget` is explicit maintenance, never ordinary startup.
It requires the genuine paused target owner, observed target configuration,
original authenticated anchor, source maintenance and separate verification
authority. The target role envelope excludes unexpected/shared/inherited writers.
Router must first verify complete business integrity and zero unresolved initial
admission obligations under that same retained target pause.

Selection locks the canonical original source slot and records the complete
target endpoint/TLS policy, actual database/schema OIDs, logical store/inventory
and fresh incarnation. It compares complete canonical identity, not a hash as
equality proof. The slot is per logical store, not per backup or owner. One
target wins; a different target fails. Repeating the exact same target/origin is
idempotent. A copied target-local slot has no authority.

`verifyPostgreSQLTargetAdmission` independently verifies original retirement,
the source slot, current target identity and origin, issuing an opaque native
capability. `admitPostgreSQLRestoredTarget` consumes that genuine target-bound
proof under explicit target maintenance, rechecks it and the complete inventory,
then atomically grants the qualified business permissions and changes the
target lifecycle to `admitted`. Selection and activation are separate database
transactions: interruptions can leave zero writers, never a second writer.
The proof also binds the configured runtime role observed through the genuine
target owner. Activation cannot grant another role; it verifies the runtime's
exact fence-column privilege contract before any business grant.

A lost selection or activation COMMIT reply is uncertain. Read durable state,
verify the exact same target and continue only through the explicit protocol;
do not infer rollback, expire/reassign a selection or blindly replay business
operations. Before/after-COMMIT process-death tests prove both intermediate states.

## Restart and retained contracts

An admitted target needs `_restore_source` in native `PostgreSQLOwnerOptions`.
The native issuer verifies the actual target incarnation against the canonical
source selection and original retirement before advancing the new owner epoch.
Wrong identity, unavailable original, source privilege regrant or altered target
incarnation refuses issuance. Ordinary startup cannot nominate a target. The
original remains an online read-only verification authority; this is not failover.

Every business write continues to use the accepted single-connection bounded
EntityLocalUnit/CRUD transaction, exact full-record guards, deterministic locking,
durability, epoch and handover barrier. v4 fence validation also binds the native
physical incarnation and lifecycle. Read-only quarantine contexts cannot gain
write rights when activation grants SQL privileges. They must be closed; a new
normal owner performs fresh verification. No raw-client or caller-SQL API is added.

Existing v3 hosts, SQLite behavior, unit capacity/Hash/redaction, post-COMMIT result
validation, D1's writer inventory and E2 enum compatibility remain unchanged.
Required real tests: `postgresql-recovery-v4.test.mjs`, existing owner/retirement/
backup and P1/P2 suites. Consumer Router tests additionally enforce financial
pre-retirement qualification and the two independently reproduced safety cases.
