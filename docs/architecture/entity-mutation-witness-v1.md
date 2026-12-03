# Native mutation witness v1

**G1 implementation review candidate — native capability unavailable.**

Owning package: `@xpell/node`. Contract: `entity-mutation-witness-v1`, version 1.
Yehudit accepted G0 and authorized this bounded G1 implementation in
[Issue #115](https://github.com/AimeVerse/aime-operations/issues/115).
The [accepted G0 HANDOFF](https://github.com/AimeVerse/aime-operations/issues/115#issuecomment-7374887141),
[independent review](https://github.com/AimeVerse/aime-operations/issues/115#issuecomment-7375071373)
and [G1 authorization record](https://github.com/AimeVerse/aime-operations/issues/115#issuecomment-7375215203)
define the scope. This repository-owned API specification accompanies the code
under collaboration policy §13.4. G1 changes remain uncommitted for Yehudit's review.
G2 requires subsequent authorization. Tamir's final shared-infrastructure review
remains deferred until a concrete isolated solution and qualification evidence exist.

## Availability and compatibility

`ENTITY_MUTATION_WITNESS_CAPABILITIES_V1` declares the accepted protocol,
including both SQLite and PostgreSQL. It is deeply frozen. It does **not** assert
that either backend implements this contract. The separate, deeply frozen
`ENTITY_MUTATION_WITNESS_RUNTIME_V1` reports `_available:false`, `_backends:[]`
and `_reason:"native-persistence-unqualified"` in G1.

| Entry point | G1 behavior |
| --- | --- |
| `initializeEntityMutationWitnessV1` | Strictly validate/capture DTOs, then throw sanitized `E_ENTITY_MUTATION_WITNESS_UNAVAILABLE`; issue no installation |
| `bindEntityMutationWitnessV1` | Strictly validate data/grants/seams; reject every supplied installation as `CAPABILITY`; issue no bound handle |
| Six private XEntityManager operations | Reject closed malformed params or unissued keys; no successful cursor, guard, cancellation, close or commit |
| Existing consumers | Existing APIs, defaults, capacity profiles, native execution and receipt formats are unchanged |

There is no issuer or registry-population/test hook, successful placeholder,
installation record, database statement, credential/CA lookup, filesystem
operation, pool acquisition, source resolution or clock/fault invocation in the
new G1 paths. No state-machine transitions or native transaction guarantees have
been qualified. Private operations remain invocable only as denial handlers
through `_x.execute`; they are excluded from both the static and reflected
module skill catalogs. This adds no transport route or model tool.

The legacy `standard-v1` capacity remains 8 records / 4 writes / 8 entity types /
65536 bytes. `expanded-v1` remains 10 / 5 / 8 / 65536. No capacity increase is
necessary for G1. A mutation witness will add read stability, not write slots or
writer authority. Neither the declaration nor a future counter replaces native
writer policy, ownership, exact row guards or application/financial verification.

## Public API

The exact TypeScript declarations and readonly result unions are in
[`EntityMutationWitness.ts`](../../src/XEntityManager/EntityMutationWitness.ts),
additively exported by `src/index.ts`. The trusted non-command APIs are:

```ts
initializeEntityMutationWitnessV1(options: MutationInitializeOptionsV1):
  Promise<MutationInitializationV1>;
bindEntityMutationWitnessV1(options: MutationBindingOptionsV1):
  Promise<BoundEntityMutationWitnessV1>;
```

Initialization accepts only `_manifest`, `_target`, `_authorize_empty_store:true`.
The SQLite target contains only `_backend:"sqlite"` and `_work_folder`.
The PostgreSQL target contains `_backend:"postgresql"`, the existing
`PostgreSQLMaintenanceOptions`, and distinct `_owner_role`, `_backup_role`,
`_verification_role` names (also distinct from `_runtime_role`). Connection
options retain the existing env-reference, database/schema, expected store and
inventory identities, TLS, optional schema version, pool and timeout shapes.
G1 checks their data shape/ranges without resolving any reference or connecting.
Actual definition digests, table allocation, emptiness, files, role ACLs, catalog
protection, schema/version/restore eligibility and permission checks remain native
G2+ work; structurally accepted input is no evidence those checks passed.

Binding requires `_installation`, `_manifest`, `_expected_generation`, explicit
`_capacity_profile`, and `_effect_entities`. Optional `_hash_policy` is only
`create-and-preserve-v1`. Optional `_owner_context` is the existing opaque native
owner type. Optional `_clock` and `_fault` are trusted bootstrap function seams;
they are descriptor-inspected but never invoked by G1. They are the sole
function-valued exceptions to the data-only DTO rule. A forged installation
cannot establish a backend or ownership context, and always refuses. G2 must
reject SQLite owner contexts and require genuine PostgreSQL normal-write owners.

`MutationInstallationV1`, `MutationObservationV1` and `MutationGuardV1` have
distinct, module-private unique-symbol brands. The installation registry has no
G1 issuer. JSON, spread, copied descriptors, UUIDs, caller digests and casts cannot
establish native identity. No G1 API returns an installation, bound descriptor,
observation, page, guard, receipt or positive commit acknowledgement.

The declared future handle has only `_descriptor`, `begin({_valid_until})`,
`readNext({_observation})`, `seal({_observation,_capture_sha256})`,
`commit({_guard,_unit})`, `cancel({_observation})` and `close()`.
There are no queries, filters, SQL strings, raw clients, evaluator callbacks,
reset, uninstall, re-admission or success-minting operations.

## Closed data contracts

Capture own enumerable data descriptors before any await. Accept only
plain/null-prototype objects, dense ordinary arrays and finite JSON primitives.
Reject accessors, proxies (including revoked proxies), symbols, nonenumerable
fields, custom array prototypes/iterators, functions, `toJSON`, prototype keys,
cycles, undefined, bigint, nonfinite numbers and unknown DTO fields. Do not
invoke caller getters/iterators/coercion. Private capability references and
bootstrap seams are separately descriptor-inspected, not JSON-cloned.

The immutable snapshots retain the existing depth-24 bound. Exact canonical
UTF-8 manifest size is at most 65536 bytes. Unit capture retains the selected
existing profile's 65536-byte budget. Full maintenance definitions retain their
existing size contract; no extra target-size profile is introduced. Safe captured
data uses the existing local-unit canonical semantics. Existing local-unit DTO
parsing remains unchanged.

`Guid` retains the exact existing case-insensitive syntax and exact supplied
spelling; future generated IDs are lowercase. `Sha256` requires 64 lowercase
hex digits. `Decimal64` is a canonical decimal string from `0` through
`9223372036854775807`, compared without JavaScript numeric conversion. These
three TypeScript aliases are strings with runtime validation, not forged brands.

The manifest is closed to `_contract`, `_version`, `_scope`,
`_definitions_sha256`, `_entities`. Scope is exact canonical app/environment
identity. Each entity has only `_entity`, `_physical_identity`,
`_physical_entity_name`, `_table`, `_definition_sha256`, `_append_only` and
`_writer_policy`. Validate the existing scope resolver, exact increasing physical
identity order and unique logical/physical/table names; reject normalized aliases.
Coverage is nonempty and may exceed the eight effect-entity bound. G1 does not
infer a complete real database inventory from this list. Backend addon reserved
table/function name collisions reject only this opt-in request; the existing
global table allocator/reserved names are unchanged.

Writer policies are exactly `read-only`, `unit-only`, `ordinary-and-unit`.
Effect grants form a nonempty unique subset of the manifest, at most eight
entities for either existing profile. A write grant on a declared read-only
entity rejects. Full coverage never implies a write grant.

The new internal unit parser captures safe JSON before invoking the unchanged
legacy validator, requires explicit `_expect` on every record and a required
safe nonnegative `_valid_until`, and returns a detached immutable unit. Every
selected profile's old record/write/byte limits still apply. It grants no
execution authority. Actual complete row equality, grant checks, hash rules,
original observation deadline and same-transaction witness checks await G2+.

## Private dispatch and failures

The private commands and their exact closed `_params` are:

| Operation suffix after `mutation-witness-` | Parameters |
| --- | --- |
| `begin` | `_binding_key`, `_valid_until` |
| `read-next` | `_binding_key`, `_observation_key` |
| `seal` | `_binding_key`, `_observation_key`, `_capture_sha256` |
| `commit` | `_binding_key`, `_guard_key`, `_unit` |
| `cancel` | `_binding_key`, `_observation_key` |
| `close` | `_binding_key` |

Any own `_ctx`, including null/false, denies. Reject unknown/missing params,
accessors or malformed GUID keys. Well-formed unissued keys still deny. No
operation provisions keys or leaks an opaque object's internals. The shared
Core command envelope is unchanged; descriptor-safe rejection is guaranteed at
these handlers' boundary, not for arbitrary getters presented to Core itself.

Initializer/binder reject with sanitized XError code/message only. The closed
`MutationErrorCodeV1` suffix vocabulary is INPUT, UNAVAILABLE, CAPABILITY,
CAPACITY, SOURCE, SCHEMA, PROTECTION, OWNER, OBSERVATION, INCOMPLETE, CAPTURE,
EXPIRED, BUSY, SATURATED, CONFLICT, CONSTRAINT, OVERFLOW, ABORTED, UNCONFIRMED.
G1 dispatch returns the exact frozen failure union, `_effect:"none"`,
`_unit_id:null`, `_record_ids:[]`, because no native authority or effect was
admitted. It never claims aborted/confirmed or echoes caller records/secrets.
Future post-admission failures retain planned unit/record IDs and distinguish
positive abort evidence from possible commit (`unconfirmed`).

## Native obligations reserved for later gates

These are required contracts, **not G1 implemented behavior**:

* Install on an independently verified fresh empty single physical store, with
  exact full business-table inventory, one scope, no aliases/restore/import
  markers and exclusive maintenance. Atomically persist generation/revision
  zero/manifest/protections; issue installation only after committed readback.
* Cover every native, ordinary/direct provider, old/new local-unit and permitted
  SQL writer using persistent row triggers and generic persisted writer policy.
  Append-only rules remain additional restrictions. Unsupported writers deny.
* Retain SQLite WAL/FULL/FK ownership envelope and qualify recursive triggers /
  private connection-local writer origin. No new SQLite epoch claim. Retain
  PostgreSQL v4 owner/incarnation/recovery contracts and qualify exact addon
  objects/ACLs without weakening legacy fingerprints or migration checksums.
* Bind only a genuine live installation to the same resolved native backend,
  complete manifest, intact catalog/source and strict provider-neutral durability.
  No restart/restore/clone re-admission or implicit startup repair in v1.
* Read fresh native snapshots in manifest order / exact case-preserved `_id`
  byte order, using bounded keyset pages. Limits are 100 rows / 65536 page bytes,
  1000 rows / 65536 cumulative canonical page-body bytes, four unsettled
  observations per genuine physical source/owner, 10000ms original deadline.
  No partial completion, caller cursor, cached eligibility or background sweep.
* Seal only native exhaustion and exact `SHA256(canonical({_pages:pages}))`.
  Guards are single-attempt, binding/source/owner/deadline-specific capabilities.
  Source/owner loss retires them; concurrency BUSY cannot advance a cursor twice.
* Consume the guard before preparation/await. In **one** native transaction,
  acquire owner/singleton/record barriers, compare revision/full record guards,
  apply existing bounded effects, revalidate counter/results/source/deadline,
  and COMMIT. Never precheck then call an old public commit in a second transaction.
  Cap the native phase at 5000ms. No application callback or password work inside it.
* A new success receipt binds exact unit/descriptor/read and commit revisions/
  capture digest and operation-local `_write_at` (null for guard-only). Validate
  the native result and durability before releasing authority; postcommit doubt
  is unconfirmed. Legacy receipt contracts do not gain these fields.

The independent review's empty-install/read-only seed problem remains open for
full B3 qualification. No special seeding bypass is introduced. Read ceilings
and coarse-counter contention still need workload measurements. Neither issue
justifies increasing transaction capacity. Router policy/financial/credential
validation, Issues #36/#74/#76 integration and preserved #99 qualification remain
separate gates; this change authorizes no admission or runtime activation.

## Verification

Focused tests: `tests/entity-mutation-witness-contract.test.mjs`; public consumer
fixture: `tests/fixtures/entity-mutation-witness/public-types.ts`. Tests assert
strict DTO rejection, no callback invocation or target creation, unavailable
SQLite/PostgreSQL initialization, unforgeable capability denial, manifest/effect
independence, unit/depth/Decimal64 bounds, private `_x.execute` denial and catalog
exclusion, unchanged capacity constants and compile-time nominal distinctions.
No simulated successful installation/read/guard/commit is used.

Run the package build and focused test from this worktree with private copied
dependencies/artifacts. Run existing local-unit, Hash, provider-neutral durability,
historical-import/durability and provider-conformance regressions unchanged.
The Issue HANDOFF records exact commands, environment, counts, file fingerprints,
environment failures and limitations. G1 passing tests establish only this
unavailable contract surface, never native persistence/writer-fencing qualification.
