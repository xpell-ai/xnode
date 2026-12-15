# MongoDB atomic EntityLocalUnit MVP

Qualified generic provider MVP, based on `e47a3b949ef6ea24d5956890e41d9d69125da40d`.
Yehudit approved the Phase 2 design and isolated fixture, accepted the reported
qualification and authorized scoped final review, commit and branch delivery on
15 December 2026. Main merge and production activation remain separate decisions. Tracking:
[AIME Operations #171](https://github.com/AimeVerse/aime-operations/issues/171),
independent of #165. This is a repository-owned executable provider contract.

## Native admission and bootstrap

MongoDB remains an independent provider. Standalone CRUD keeps its existing
behavior; standalone atomic requests explicitly fail with
`E_ENTITY_MONGO_ATOMIC_UNSUPPORTED`. There is no fallback to another provider.

Atomic mode is a trusted named-connection setting, not an entity/command option:

```json
{
  "entity_providers": {
    "mongo": {
      "example": {
        "_uri_env": "EXAMPLE_MONGO_URI",
        "_db_name": "example",
        "_transactions": {
          "_store_id": "3bba489a-2154-4ee2-b9d7-5d179fd17d7f",
          "_replica_set": "example",
          "_database": "example",
          "_timeout_ms": 5000
        }
      }
    }
  }
}
```

Do not copy this illustrative store UUID into a real deployment. The host owns
store identity and credentials. Existing configuration is not modified by this
implementation or its tests.

`initializeMongoAtomicStore(options)` is a trusted, explicit **fresh empty
database** initializer exported from `@xpell/node`. Each option supplies an
existing EntityProvider construction definition and an identity resolved by
`resolve_entity_scope_identity`. Definitions select the named connection through
`_storage._mongo._connection`; all supplied options must use the same connection.
Initialization creates declared collections/indexes plus the private
`__xpell_entity_atomic_v1` store and scope manifests. It publishes the store
record last. Any existing collection causes refusal; a partially initialized
database must be discarded/reviewed explicitly, never silently repaired or
promoted. Concurrent provisioning or legacy writers during initialization are
unsupported. Normal registration, binding and commit do not provision metadata
or migrate collections/indexes. Existing data migration is outside this MVP.

The actual writer must be a MongoDB 8.x replica set with a writable primary,
sessions, persistent WiredTiger, majority journaling and no arbiters. Missing
visibility of required server/configuration information fails closed. Sharded
clusters are outside initial admission. Connection options are copied/frozen;
conflicting retry/deadline settings reject. Required settings include disabled
read/write/adaptive retries, buffering and automatic DDL, plus bounded socket,
connection, selection and queue waits. Native command monitoring is required:
the exact session/request COMMIT reply must acknowledge success without a
write-concern error; a resolved driver promise alone is insufficient. Listeners
retain only acknowledgement facts and are removed on session cleanup. The installed driver's deprecated
`timeoutMS` has no effect and is deliberately not used. Transactions also have
a wall-clock precommit deadline, native commit time limit and write-concern timeout.

After explicit initialization, register entities through the existing
EntityManager and bind through the existing trusted API:

```ts
const bound = await bindEntityLocalUnit({
  _app_id: "example", _env: "test",
  _entities: [{ _entity: "effects", _write: true }, { _entity: "receipts", _write: true }],
  _durability_contract: "provider-neutral-v1",
  _capacity_profile: "expanded-v1"
});
```

The manager must already be loaded through normal host composition. No new
module, transport operation, raw client/session API or alternate transaction
architecture is introduced. Binding requires genuine Mongo providers sharing
one actual connection, database, store, app/environment and manifest. Physical
aliases, schema/index/collection-UUID drift, closed/disposed providers and mixed
providers/clients fail closed. A capability name alone grants no authority.

## Atomicity, concurrency and ownership boundary

Each unit uses one explicit session with primary reads, snapshot read concern
and transaction-level `w: majority, j: true`. It first performs a real changing
write to a persisted app/environment anchor, then reads exact guards and writes
records. Guard-only units also take this barrier. All supported ordinary CRUD
mutations in an admitted atomic store use the same barrier and native
transaction, including multi-record update/delete. No process-local mutex or
implicit session propagation is used. A local settings opt-out cannot register
into a published atomic store. Atomic providers disable the legacy raw runtime
entity handle to avoid bypassing these supported mutation paths.

This serializes qualified writers within one app/environment, including
present/absent guard cycles; distinct scope anchors can progress independently.
Snapshot isolation alone is not advertised as serializable guard protection.
The guarantee applies to qualified current provider writers. Arbitrary direct
database access, administrators and older binaries can bypass application
protocols; admitting them as concurrent writers is unsupported.

Ownership is explicitly `{ _mode: "unfenced" }`. Every supplied `_owner_context`
is rejected. The existing unit `_lease` validates stored claimed state, owner,
epoch, version and unexpired lease; it is **not** a persistent store-owner issuer,
revocation barrier or production writer-fencing service. No fenced-ownership or
Router financial-readiness claim is made.

## Existing unit and receipt contracts

The closed DTO is unchanged: GUID correlation ID, fixed GUID record observations,
full `_expect` (including absence), create/update, optional lease and expiry.
No unit queries, deletes, callbacks or cross-app selectors. Standard capacity is
8 records/4 writes; expanded is 10/5; both retain eight entities and 65,536 bytes.
Registry/schema pins, grants, exact canonical JSON, absent/null distinctions,
unique indexes, immutable and append-only fields and prepared/final byte bounds
remain enforced. Implicit Mongoose hydration defaults cannot change a stored
absent field in an exact guard. Ordinary append-only update/delete are denied.

Opt-in `create-and-preserve-v1` reuses common plaintext admissibility and bcrypt
cost 10; hashing occurs before transaction entry. Encoded/default/null Hash
creation and Hash mutation in unit updates reject; updates preserve existing
stored hashes. Without the policy, Hash-schema writes remain unsupported.
There is no digest/fingerprint of a credential-bearing proposal.

Final registration, connection, clock, expiry and lease checks run immediately
before COMMIT submission. The transaction body and COMMIT are never automatically
replayed. Precommit failure aborts the whole transaction and emits no mutation
event. Any failed COMMIT submission is conservatively
`E_ENTITY_MONGO_WRITE_UNCERTAIN`; cleanup cannot prove rollback. Result or
acknowledgement failure after confirmed commit is
`E_ENTITY_LOCAL_UNIT_RESULT_UNCERTAIN`. Neither error permits blind replay.
`_unit_id` is correlation, not a durable idempotency log. Consumers must reconcile
their actual business records before deciding on a fresh attempt.

Binding descriptors reuse `provider-neutral-v1` and add `_backend: "mongo"`,
`_store_identity._kind: "mongo-store-v1"`, pinned store UUID/version/inventory,
and `_durability_profile: "mongo-majority-journaled-v1"`. Successful `_durability`
is `{ _backend: "mongo", _profile: "mongo-majority-journaled-v1" }`; confirmed
attestation includes the existing exact unit ID/commit fields. There are no
invented SQLite pragmas or PostgreSQL tags. The existing committed-result
validator checks full result records, defaults/Hash values, change-list order and
consistency before notifications/confirmed attestation. Hash values are redacted
from opt-in notifications. Delivery remains best effort, not an outbox.

## Reproduce native qualification

Use the existing qualified Node 22.23.4/Mongoose 9.12.1/driver 7.8.0 dependencies;
no install, upgrade or shared SDK activation. Compile the affected graph into an
isolated output directory using `tests/tsconfig.mongo-atomic.json`
(EntityProviderConformanceTests entry), with the test `dist` path
pointing only to that isolated build. No production build directory is written.

The explicit fixture utility requires the existing local MongoDB 8.0.40 image
digest and never pulls. It creates only labeled task-owned fixtures: a
three-member disk-backed replica set on loopback 27171–27173 and a separate
standalone on 27174. It verifies fixture ownership before reuse/stop. Existing
port-27018 MongoDB, PostgreSQL, stores, worktrees and services are untouched.
Each unit test uses a synthetic, uniquely named database and removes only that
database. Destructive restart/election/majority-loss tests target the owned
fixture only. Its disk volumes are retained after stopping for review.

```sh
node tests/mongo-native-fixture.mjs start
node node_modules/typescript/bin/tsc -p tests/tsconfig.mongo-atomic.json
XNODE_MONGO_ATOMIC_TEST=yes node --test --test-concurrency=1 --test-timeout=240000 tests/mongo-local-unit.test.mjs tests/mongo-local-unit-concurrency.test.mjs tests/mongo-local-unit-durability.test.mjs
XNODE_MONGO_NATIVE_TEST=yes XNODE_MONGO_NATIVE_URI='mongodb://127.0.0.1:27174/xnode171_standalone?directConnection=true' node --test tests/mongo-provider.test.mjs
node --test tests/entity-provider-conformance.test.mjs tests/local-unit.test.mjs tests/hash-local-unit.test.mjs tests/local-unit-durability-contract.test.mjs tests/sqlite-input-validation.test.mjs tests/sqlite-ordering.test.mjs
node tests/mongo-native-fixture.mjs stop
```

Native suites import the affected graph directly. Existing shared regression
suites also require the baseline isolated package entrypoint (`dist/index.js`);
this qualification reused its unchanged accepted build alongside the newly
compiled graph. It is not a clean full-package build or npm-consumer qualification.

Native tests cover explicit session/concern/command counts, full-record/absence
guards, ordinary CRUD races across processes, scope independence, five-write
rollback, late unique failure, Hash/lease/expiry/authority limits, opt-out/handle
rejection, schema drift, postcommit corruption, real wire loss, actual worker
SIGKILL, disk-backed replica-set restart, primary election and OS-verified
majority loss. A real wire-reply fault also proves that an `ok: 1` reply containing
a write-concern error is rejected rather than receiving a confirmed receipt.
Skipped/mock tests cannot establish these native guarantees. Whole-project
typecheck retains the pre-existing `XNode.ts:289` TS2554 mismatch against local
Core artifacts; the affected provider graph is checked separately.

This MVP does not integrate Router, migrate data, implement fenced ownership,
change dependencies/configuration, activate a shared runtime, or qualify
production financial recovery, sharded deployments, arbitrary writers, hardware
failure or filesystem/media guarantees beyond the tested native durability lane.

## Review qualification — 15 December 2026

Final suites: **34 native atomic tests, 25 standalone CRUD/rejection tests and
142 shared regressions passed**, zero failures, cancellations or skips. The
strengthened OS-verified primary-loss case also passed separately; it is an
additional execution of an existing case, not another distinct test. Scoped
TypeScript compilation and diff checks passed. The sole whole-project typecheck
error remains the pre-existing XNode/Core TS2554 described above. Existing
PostgreSQL native evidence is reused; no existing PostgreSQL instance was tested
or changed in this task. No clean npm-consumer or CI qualification is claimed.

Fixture debugging corrected shutdown-quiescence and transient-election probes
to use verified process pauses; an inadequate harness timeout was increased.
Wire qualification rejects both lost acknowledgements and `ok: 1` responses
containing write-concern errors. It does not claim an installed driver bug.
Earlier failed diagnostic runs are retained locally, superseded by the final
passing suites. Detailed source/evidence hashes are in
`mongodb-entity-local-unit-v1-qualification.json`.

## Final delivery review — 15 December 2026

The complete implementation and focused fixture/test changes were reviewed
against #171's acceptance criteria. No blocking defect was found. All 21 accepted
source hashes and four accepted report hashes matched before delivery-only
documentation edits; runtime and test source remain identical to the accepted
qualification. Accepted native/shared tests were not rerun.

An isolated archive of reviewed commit `e47a3b949ef6ea24d5956890e41d9d69125da40d`
and the delivery candidate were each checked with `tsc -p tsconfig.json --noEmit`
using the same installed dependencies. Both exited 2 with the byte-identical sole
diagnostic `src/XServer/XNode.ts(289,57): error TS2554: Expected 0-1 arguments, but got 2.`
The unchanged XNode call supplies two arguments to `_x.start`; the installed Core
declaration is `start(owner?: object): boolean`. XNode, package/dependency files
and the project compiler configuration are unchanged. This establishes the
existing limitation independently of the MongoDB changes; it does not claim a
successful full-package build.

Fetched remote main remains `d128af11e44c4d96a65d727eb59b884ef45866b9`, already
an ancestor of this branch; there are no incoming main commits to merge.
The qualification receipt preserves the accepted source/report digests and the
original review-receipt digest. Portable, sanitized case names/results and the
baseline comparison are committed in
`mongodb-entity-local-unit-v1-evidence.json`; original raw diagnostics remain
local and unchanged. Sanitized summaries omit stdout, durations, workstation
paths, container identifiers and incidental environment details. They report
accepted historical executions, not new test runs.

#171's final HANDOFF records the delivered commit and remote verification.
Remaining merge work is repository PR/review and applicable required checks,
resolution or an authorized treatment of the existing full-build limitation,
and explicit approval to merge. No main merge is authorized here. #171 remains open with
`status:in-progress` and `executor:codex`. Its existing board synchronization
jobs failed with `unknown owner type`; Issue metadata is verified, Project
fields are not. No workflow/configuration repair or state toggle was performed.
