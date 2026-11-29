# P3 D3 clarification — durable source fencing before restore admission

Status: decision requested; no source-retirement implementation is authorized by this proposal.
Task: AimeVerse/aime-operations#75. Accountable owner: Yehudit-Miryam.
Date: 2026-11-29.

## Approved outcome and discovered gap

The owner approved D1–D4 and implementation in [approval record](https://github.com/AimeVerse/aime-operations/issues/75#issuecomment-7252201465), subject to complete contract alignment and: "Stop for clarification if the detailed contract contains additional material decisions or unexpected source changes."

The reviewed contract SHA-256 is `727c44d98e79f73826d824ae5b4375ee7eb705b82a939f2da77f50102d0f8bf5`. Its section 10/decision D3 says explicit source-offline/fenced authorization is required. The new owner approval correctly requires **proof** the original store cannot continue writing.

The contract does not specify a durable source-retirement operation, its issuer/permissions, proof revalidation or controlled source re-admission. This is a material recovery/security contract, rather than a flag to infer during implementation. Existing schema v3 has required=true, owner UUID, epoch and lock anchor; it has no retired/restore state. The accepted contract preserves v3 DDL/checksums and describes owner-role prerequisites, not withdrawal/regrant of a source's application privileges.

No unexpected base-source drift was observed. The gap concerns restore admission only; it does not revoke the owner's D1/D2/D4 approvals.

## Why existing checks are insufficient

- The advisory lock is database scoped. A restored copy in another database has a different locking domain even when its logical business-store UUID is identical.
- Closing the old session/node stops that instance, but does not prevent a new source instance acquiring its own lock and advancing its source epoch.
- An epoch advance in the restored copy cannot fence transactions in the original database.
- Failure to reach a source endpoint does not prove the source cannot write.
- A caller boolean, unsigned manual statement or local pending marker does not establish a verified, durable original-store fence.
- Ordinary native backup/restore and business-integrity checks remain necessary but do not establish this separate property.

The current native restore primitive returns restored-pending-qualification only. No completed PostgreSQL Router restore-admission path exists, and no source-retirement ACL/metadata changes have been implemented or run.

## Option A — explicit native source-retirement protocol (recommended)

Approve a scoped generic Xnode operation for durable source fencing, consumed by Router's restore gate. Proposed name `fencePostgreSQLSourceForRestore` is not an existing API.

Proposed contract for review:

1. Bind the original source to the authenticated backup provenance, exact trusted physical source configuration, business UUID, schema/inventory and genuine native owner. A different database/endpoint/copy must not substitute for the source.
2. Close admission, establish write quiescence and drain all qualified writes while retaining the original owner. Check the complete known writer/role inventory. Unexpected/shared/inherited privileges that cannot safely be withdrawn fail closed.
3. Under explicit source-maintenance authority, use the advisory/fence-row handover barrier and exact previous owner/epoch checks. Persist the retirement epoch and withdraw **only explicitly qualified source write/owner-issuance permissions**. Preserve business rows, credentials, schema v3 DDL/checksums, SQLite behavior and other stores.
4. Verify the committed effective privileges/state by independent readback. Existing contexts, ordinary CRUD and a new source startup must all fail closed. A missing/uncertain acknowledgement issues no success proof; reconcile before proceeding.
5. Issue an opaque native proof bound to the original source identity and retirement state. Cross-process/restart use requires fresh positive verification through a defined trusted native issuer, not deserialization of a capability.
6. Router may admit the restored store only after this proof, full physical and business qualification, and its existing quarantine checks. If the original cannot be positively verified, remain quarantined.
7. Source re-admission/regrant is a separately authorized controlled operation. No automatic undo, role repair or reacquisition. No source-retirement operation will be executed against an existing/live installation under #75; qualification uses only disposable synthetic stores.

Acceptance additions: source and clone cannot both become ready; source restart is rejected after retirement; retained pooled transactions satisfy the handover barrier; extra roles and inherited privileges refuse; wrong physical source/UUID/schema/proof refuses; interruption and uncertain commit retain quarantine; a plain source shutdown or network outage never fabricates proof. Existing backup encryption/authentication and all P1/P2/SQLite gates remain mandatory.

This option requires owner approval of the new source privilege/lifecycle protocol. If implementing it requires a new metadata migration or a different authority model, return for further review rather than silently rewriting v3.

## Option B — independently trusted operations fence

Keep source retirement outside the SDK. Define an approved operations/control-plane issuer that can positively attest the original source is unable to write and bind that evidence to the original physical/logical identity. Router consumes that genuine proof through a reviewed native boundary.

No such qualified issuer currently exists in the inspected sources. This option needs its authority, verification and restart semantics specified before restore admission can be implemented. A checkbox, missing TCP connection, arbitrary callback returning true or unverified operator assertion is insufficient.

## Requested owner decision

Approve Option A's explicit source-retirement contract, or select Option B and identify the trusted fencing authority/proof contract. The already approved D1/D2/D4 implementation remains preserved; further implementation is stopped under the owner's explicit clarification gate.

No merge, closure, #76, production data, active-service changes, paid calls, deployment or publication is authorized or performed by this decision record.

