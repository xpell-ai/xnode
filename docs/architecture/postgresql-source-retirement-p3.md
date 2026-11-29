# PostgreSQL native source retirement — P3

> **Recovery NO-GO (2026-11-29):** source retirement does not select one
> restored physical target. See the [proposed v4 decision](postgresql-restore-admission-v4-decision.md).
> Existing implementation below is historical and has not been corrected.

Issue: AimeVerse/aime-operations#75. Accountable owner: Yehudit-Miryam.
Option A approval: https://github.com/AimeVerse/aime-operations/issues/75#issuecomment-7253327512.
Status: implementation under qualification; not acceptance or permission to operate a live source.

The approved Option A proposal remains preserved at Router commit
7738ad8e2bebb3754e9ad2f809edfa66b635b64d. This document records the native
implementation contract. No new metadata migration is introduced. The v3 DDL,
migration checksums, required fence, complete-record semantics and SQLite
behavior remain unchanged.

## Native authority and durable state

`inspectPostgreSQLSource` captures original physical/logical provenance only
while a genuine native owner is quiesced. The anchor includes the trusted
endpoint/TLS policy, actual database/schema OIDs, complete store UUID,
inventory, owner UUID and exact decimal-text epoch. The endpoint namespace
never contains a username, password or certificate body. Router includes this
anchor in its authenticated backup manifest; it is data, not a capability.

`retirePostgreSQLSource` requires explicit maintenance authorization, the
genuine source owner and its current pause, the exact prior anchor and separate
qualified runtime/owner roles. The maintenance login must be the sole explicit
database/table owner, without inherited/member roles or elevated cluster
privileges. Qualified application roles cannot own schema objects, create
objects, inherit permissions or grant them onward. Unexpected writers, PUBLIC
write grants, role sharing, extra functions and security-definer functions
refuse the operation. They are never silently repaired.

The dedicated owner advisory session remains held. The maintenance transaction
takes the existing fence row FOR UPDATE, completing the shared/exclusive
handover barrier. It checks the original owner/epoch again, advances the epoch
exactly once and sets a fresh owner UUID, then withdraws table and column
INSERT/UPDATE/DELETE/TRUNCATE/TRIGGER/REFERENCES privileges of the qualified
runtime and issuance roles. Business records, credentials and schema structure
are unchanged. PostgreSQL ACLs plus the new fence identity are durable state;
there is no inferred retirement boolean or rewrite of migration v3.

Only a confirmed COMMIT followed by independent effective-privilege readback
can issue a genuine proof. The old context is revoked. A lost COMMIT reply is
`E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN`; no success proof, rollback assertion or
automatic retry follows. Independent verification can reconcile committed
retirement without submitting it again.

## Restart verification and admission

`verifyPostgreSQLSourceRetirement` establishes a new native connection to the
original trusted endpoint and positively verifies the exact physical/logical
identity, prior epoch + 1, different owner, server/durability/ledger state and
absence of qualified write/issuance privileges. It issues an opaque process-
local proof. `assertPostgreSQLSourceRetired` accepts only genuine proofs and
performs fresh positive verification. JSON serialization, source shutdown,
network failure, a different copy or caller boolean cannot issue proof.

The proof protects the qualified application-role envelope. PostgreSQL cluster
administrators and explicitly trusted maintenance authority can physically
alter ACLs; they are not claimed to be cryptographically powerless. Such
changes are outside source re-admission authorization and fresh verification
rejects effective regrants. Original-source re-admission needs separate owner
authorization; this package supplies no automatic re-admission path.

Ordinary owner-role provisioning refuses any nonzero-epoch source. Restored
role provisioning is available only through a genuine one-shot receipt from
an actual empty-target native restore. The receipt is bound to the target and
consumed before grants; it cannot be cloned, serialized, replayed or retargeted
to revive an original retired store. Append-only grants and function ACLs are
rebuilt exactly as in fresh initialization. A partial/uncertain role operation
remains quarantined; no automatic repair/regrant is promised. Use a newly
authorized empty target after investigation rather than overwrite a partial one.

Router retains authenticated persistent restore quarantine, performs complete
physical and business integrity verification, positively re-verifies the
original source and only then admits the restored store. Each later restart
repeats original-source verification and current business integrity checks.
An inaccessible original therefore blocks restored-store re-admission. This
is a controlled restore protocol, not automatic failover or HA.

## Quiescence and native backup

The native write gate refuses ordinary CRUD and mutating units while paused,
including direct provider/EntityManager bypass attempts. Genuine read-only
expected-record/absence guards remain usable for integrity qualification;
actual operation preparation determines whether effects are requested. Binding
verification still checks the full writer policy, store and context. Every
unit retains transaction-side fencing and post-COMMIT result validation.

Fixed pg_dump/pg_restore 17.12 helpers accept independently checked absolute
binary paths and SHA-256 identities, bounded streams and separate credential
references. They expose no SQL, client or process callback. Backup output is
streamed into Router-owned authenticated encryption. Restore consumes only a
fully authenticated private unlinked descriptor after digest verification;
no unauthenticated plaintext reaches pg_restore. Native restore is restricted
to a separately authorized empty target and returns pending qualification.

## Qualification and boundaries

Real PostgreSQL tests cover durable retirement, a new source process refusing
startup, separate-process proof verification, exact provenance, unknown/PUBLIC
writers, inherited roles, the actual row-lock barrier, lost COMMIT response,
unreachable/wrong source and hostile synthetic regrant. Native backup tests
exercise real pg_dump/pg_restore, complete records/schema, one-shot grants,
named plaintext, wrong digest/tool and nonempty-target rejection. Exact final
counts/source/package identities belong in the qualification receipt; this
contract does not claim unrun release, Router or regression checks.

Only disposable synthetic stores are authorized in #75. No production source
retirement, live-service changes, paid requests, deployment, package publication,
merge, issue closure or #76 work is authorized by this document.
