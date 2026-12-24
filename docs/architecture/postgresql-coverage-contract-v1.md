# PostgreSQL coverage contract v1

**Review Candidate — Not Approved** · Proposed optional EntityManager capability · Default off · No provider qualified

## 1. Decision and guarantee

**Start with XNode Startup Batching under strict admission.** Evaluate store-level ownership next, then compare indexed outstanding discovery with the full audit. Consider a durable coverage head only if that work leaves a continuity gap that prevents meeting the startup objective. Sections 3–6 describe the conditional coverage design for that decision.

### Delivery order and gates

| Order | Proposed design | Evidence required before proceeding |
|---|---|---|
| 1 · XNode Startup Batching | Consolidate catalog, schema, role and inventory checks across registrations and bindings within the same protected startup interval. Return per-binding evidence for the exact layouts, grants, capacity and policy. Reuse it only while physical identity, owner, registration and protection checks remain current. Keep transaction-side guards, full qualification and recovery. Make no change to the steady-state write path. | Compare against matched strict starts using identical inventories, data and decision rules. Explain each saved statement and count rows, pages and leases. Wrong or stale permissions, layouts, identities or descriptors must still fail. A change during startup invalidates staged results and requires fresh verification. Measure the actual savings within the 7,696-statement fixed portion before setting a target. |
| 2 · Consumer ownership evaluation | Test whether the existing native store fence can replace blanket per-account claims. Separate current write authority from persisted historical attribution. Audit every path that reads or writes per-account owner fields, including uncertain commit, recovery, authorization and restore. Retain any guard with distinct business semantics until equivalence is established. | Treat the 50,088 statements at 100 accounts as the size of the measured phase. Verify stale-writer rejection, exact attribution, settlement and recovery under crashes and ownership handover. Keep strict claims if the proof fails. No deferred claims on first use. Consumer changes require separate approval. |
| 3 · Indexed discovery | Evaluate existing indexed fields first. Consider an active-only index if the consumer lifecycle supports it. Compare both directions against the full independent audit, including blocked work, reopenings, missing dependencies and partially applied operations. Initially derive any targeted recovery list from that full audit. | Prove exact set membership and affected dependencies, including absence. A negative result can justify skipping the full audit only when continuity and completeness are independently established. Measure index maintenance, WAL and write tails alongside startup scans. |
| 4 · Residual continuity decision | Reassess after the first three steps. If strict startup meets the agreed objective, omit the coverage head. If bounded restart still requires durable continuity, document the missing guarantee and compare the singleton with bounded partitioning. Evaluate cross-partition atomicity and coverage of every writer before selecting either. | Require independent evidence of write coverage, restore freshness and fallback. A singleton must pass contention tests across unrelated accounts. Partitioning must prove complete enumeration and atomic updates across affected partitions. Keep strict admission whenever the proof is unavailable. |

For batching, the proposed boundary is an internal EntityManager bootstrap operation with no new wire endpoint. Resolve registered identities and exact requirements first, then batch the compatible checks per physical store and protected verification interval. Bind each result to the observed schema, grants, layout and current owner or maintenance context. Use a fresh check across interval boundaries. If a batch is unsupported or incomplete, use the existing individual checks under trusted authority. Drift or mismatch follows existing strict refusal rules. Keep results private to bootstrap and preserve readiness ordering.

Run future comparisons on equivalent fixtures at the same offered write load and concurrency. Agree on a regression margin before qualification and measure throughput, p95/p99 write latency, lock waits, retries and WAL. Keep List at 2 SQL and Open at 6 on eligible cohorts. Measure the first request as well as steady state. Readiness requires all mandatory checks and authorized recovery to have completed.

### Conditional coverage guarantee

For one physical installation, one app/environment and one closed policy scope, a successful verification at revision *r* would attest the following.

1. The approved consumer validated the complete baseline for this exact store, policy and dependency set.
2. Every committed change since that baseline participated in the native protocol. Source data, declared projections, outstanding membership and coverage advanced together. No intervening invalidation remains unresolved.
3. A completed discovery returns exactly the protected outstanding keys at *r*. Only a verified, exhausted traversal with zero members can attest **empty at r**. Readiness still requires current authority, all independent gates and a final check at the same revision.

The claim is conditional on an honest, complete consumer validator and the control boundary in §4. XNode cannot infer intent, prove business correctness independently, guarantee delivery outside the store, detect an indistinguishable privileged rollback, or certify future state. An epoch proves current authority. A successful audit, local receipt, high-water mark, clean shutdown, elapsed time or empty query alone supplies no continuity.

| Owner | Required responsibility |
|---|---|
| XNode / EntityManager | Resolve physical identities and grants, verify placement and protections, issue opaque handles, compare complete guards, enforce transaction participation, versioning, invalidation, stable enumeration and refusal. |
| Application | Define the invariant, exact dependency closure including reverse edges and absences, validated transitions, authorization, durable intent, projections, obligation keys and indexes, finality, reopening, recovery and readiness. Supply an independent full audit. |
| Store operator and release owner | Control binaries, secrets, every login and administrative channel, enforce maintenance exclusion, establish continuity and approve migrations and restore origin. A client assertion cannot establish any of these. |

**Example.** A lending application maintains one outstanding key for each book on loan. Checkout guards the copy and borrower and adds the key. Return closes it. Reversing a mistaken return reopens it. Deleting a borrower must check dependent loans. Changing one key to another leaves the count unchanged. Only the consumer knows which copy belongs in the set.

**Read-only mapping to a routing consumer.** Admission, dispatch, rejection and settlement may change obligations even when a parent revision stays fixed. Later adjustments can reopen a closed case. The consumer must reconcile grants, reservations, immutable receipts, usage and balances, including blocked review. A store epoch cannot replace historical attribution or per-record ownership checks without a separate equivalence proof. No consumer policy enters the provider.

## 2. Existing boundaries and proposed extension

The source baseline for relative links is XNode `d128af11e44c4d96a65d727eb59b884ef45866b9`. Later checkpoints below are comparison evidence only.

| Existing contract | Reuse and limit |
|---|---|
| [Portable V1](entity-provider-portable-v1.md) and [PostgreSQL P1](postgresql-entity-provider-v1.md) | Keep provider placement, exact values, scalar filters, identity and result envelopes. [Provider operations](../../src/XEntityManager/PostgreSQLEntityProvider.ts) are individually atomic. Separate finds cannot prove joint absence. |
| [P2 unit](postgresql-entity-local-unit-p2.md) and [detailed plan](postgresql-entity-local-unit-p2-plan.md) | Extend the trusted [manager binding](../../src/XEntityManager/XEntityManager.ts) and [native unit kernel](../../src/XEntityManager/PostgreSQLLocalUnit.ts). Preserve [capacity and canonical guards](../../src/XEntityManager/EntityLocalUnit.ts), [commit validation](../../src/XEntityManager/EntityLocalUnitBackend.ts) and [runtime transaction](../../src/XEntityManager/PostgreSQLRuntime.ts). A confirmed unit covers one result. |
| [P3 owner checkpoint](postgresql-owner-context-p3.md), [source fence decision](postgresql-source-fence-decision-p3.md) and [retirement](postgresql-source-retirement-p3.md) | [Ownership](../../src/XEntityManager/PostgreSQLOwnership.ts) issues a genuine context and drains writers. [Schema and fence checks](../../src/XEntityManager/PostgreSQLSchema.ts) bind incarnation and epoch. Current isolation and synchronous-commit checks do not identify validated application intent. |
| [Restore decision](postgresql-restore-admission-v4-decision.md) and [v4 recovery](postgresql-recovery-v4.md) | Keep [native backup](../../src/XEntityManager/PostgreSQLNativeBackup.ts), [physical identity](../../src/XEntityManager/PostgreSQLRecovery.ts), [source selection and verification](../../src/XEntityManager/PostgreSQLSourceRetirement.ts) and target activation. The later v4 decision resolves the historical retirement-only gap. |

The inspected descendant `67f2937a6d34b15a51c0a9469016c3afe9cdb617` includes `PostgreSQLCatalog.ts` batching, `ManagedReads.ts` generation-scoped locked reads, shared pool admission and `PostgreSQLReadBoundary.ts` inventory including store instance and origin. Its renewable profile distinguishes active and admitted stores after native verification. A pause, lost owner or restart ends read-generation authority. These additions are absent from the baseline. Porting them would need separate review.

The separate [mutation witness v1 proposal](https://github.com/xpell-ai/xnode/blob/e2e32e50a29f6bb6fa63a6968d97d97f70606627/docs/architecture/entity-mutation-witness-v1.md) declares an unavailable capability for bounded observation through one guarded attempt on a fresh installation. It excludes restart and restore admission. Reuse its exact manifest, unforgeable-handle and compare-at-commit principles. Do not reinterpret its revision, mint its guards or extend its installation promise. If combined later, require a single compatible transaction barrier and migration plan. Reject simultaneous independent installations in v1.

| Option | Result |
|---|---|
| Batch catalog checks and reuse a paused snapshot | Lower round trips within a strict audit. All relevant records still require inspection after restart. |
| Index lifecycle values or use a mutation counter | Useful for candidate discovery or detecting change during one read. Omitted obligations, ambiguous terminal states and an unvalidated change can all escape. Keep the full oracle. |
| Add one durable coverage head and protected membership per closed scope | Proposed minimum for cross-restart continuity. Trades write serialization, narrow privileges and full exceptional audits for bounded admission. No external store or background repair. |

## 3. Proposed vocabulary and model

All names below are illustrative. This is a trusted server binding behind EntityManager. No new wire operations, public transaction callbacks, raw clients, caller SQL or executable policy payloads. External commands still enter through Wormholes and `_x.execute`. Registration and trusted host composition control capabilities. No grants derive from a descriptor or client context.

```text
bindCoverage(manifest, nativeOwner, requestedVersion) → Handle | Refusal
Handle.qualify(qualificationAuthority, pause, auditedSnapshot, validatedBaseline) → HeadReceipt | Refusal
Handle.commit(approvedTransition, expectedHead, boundedUnit) → CommitResult
Handle.verify(pause, expectedManifest) → Observation | Refusal
Observation.next() → Page | Exhausted | Refusal
Observation.finish() → VerifiedSet | Refusal
Handle.invalidate(maintenanceAuthority, reason) → DirtyReceipt | Refusal
Handle.close() → revoked
```

* **Manifest.** Freeze closed data before asynchronous work. Require exact version, provider and durability profile, logical store and physical incarnation, app/environment, complete sorted physical inventory, layouts, read/write masks, writer identities and release versions, role and protection definitions, configuration identity, invariant and membership-policy versions. Resolve aliases before comparison. Reject duplicates, partial inventory, undeclared reads or writes and unsupported profiles. Compare actual values, using digests only to assist lookup. Store no credentials.
* **Native durable head.** One logged singleton per installation in v1. Bind immutable baseline identity, manifest, audited snapshot identity, origin and selection, fresh generation, status, exact revision, last advancing owner/epoch, member count and invalidation reason. Keep the last writer distinct from today's owner. Use bounded nonnegative decimal integers with exact comparisons. Start at zero in a new generation. Never wrap, reset in place or reuse a generation. Preserve audit provenance through invalidation.
* **Consumer state.** Application-owned source rows, current projections and indexed exact membership live in the same store. Each member has a stable unique obligation key, dependency identities, class and expected version. Include blocked, actionable and global obligations. Only active keys inhabit the discovery index. For P2, model closure as a guarded status update with a protected active-only index and reopening as reinsertion into that index. This requires separately reviewed index support. No local-unit delete is assumed. Protect it like source data. Counts detect some inconsistencies. Equality comes from an exact baseline and checked insert, replace and removal transitions. No digest or count substitutes for comparing keys.
* **Capabilities.** Require genuine issuer-bound owner, pause, snapshot, observation and single-use approval handles. Bind approval to validator identity, generation, expected revision, exact normalized proposal, full guards, expected effects and original deadline. Reject copies, stale bindings, mismatched effects and late use. Persist data only. The registered host validator issues approval outside the transaction on a native snapshot bound to the expected head. Consume it once before preparation. For generated fields bind exact derivation rules and verify the resulting values. Any unguardable input excludes this transition. A client boolean, deserialized receipt or process cache grants nothing.
* **Results.** Bind receipts to scope, generation, revision and operation identity. Return a verified set descriptor only after native exhaustion and final revalidation. It identifies the snapshot, exact total, classes and consumed traversal. Pages remain provisional until then. Refusals carry a stable reason, disposition and effect certainty (§6), without record bodies or driver details. Close, loss or owner change revokes outstanding handles. No time-based extension.

## 4. Enforcement and trust boundary

**PostgreSQL feasibility condition.** A current runtime login can hold direct entity DML privileges. Merely adding a call to the unit executor leaves that route open. For a first proof, require one isolated, trusted native writer process with exclusive custody of a dedicated writer credential. Deny DML to general runtimes, independent clients and old binaries. Keep issuer, read, backup, verification and maintenance powers distinct. Only an explicit qualification authority may seal a baseline. The writer may advance an already qualified head under the prescribed checks, never qualify a dirty one. Verify effective table, column, function, schema and database rights, inheritance, memberships, object owners, default grants, triggers and actual connected principals. Preserve locking privileges only as narrowly required. No shared writer secret, caller-set session flag or general proof-edit endpoint.

The following rules are mandatory for a provider claiming v1.

1. Under the existing owner barrier, serialize all covered writers on the head. Require the current qualified generation and exact revision. Install reviewed native protections on **every** source, projection and membership mutation. A transaction must begin with an approved, bounded change set or be denied. Record actual physical entity, exact key, operation and before/after versions, including indirect effects. A transaction-local change set must be inaccessible to general callers. Require an exact expected head for each transition. Reject a proposal derived from a different revision even when all supplied record guards still match.
2. Require a storage-enforced check at commit that every affected row was accounted for exactly once, that full normalized effects match the sealed plan and that the head advanced exactly once or became dirty. A missing finalization must abort. A possible design uses protected change capture and deferred enforcement behind the native writer. No unverified trigger, function privilege elevation or advisory convention qualifies. **Proving this mechanism with the existing ACL, append-only and fingerprint constraints is an open gate.** If unavailable, deny writes in this profile and retain strict operation elsewhere.
3. Take locks in order — shared fence, coverage head, then P2 physical identity and exact record ID order including projections. On one client in one SERIALIZABLE transaction verify store, schema, owner, incarnation, synchronous durability, full expectations, absence and predicate dependencies. Preserve immutable and Hash rules, uniqueness and append-only protections. Recheck registration, lease, expiry, policy and revocation through the final synchronous pre-COMMIT guard. Hold locks to transaction end. Ownership handover takes the exclusive fence first.
4. Every validated mutating commit advances revision by one. Guard-only reads leave it unchanged. A failed validator, changed dependency, unknown effect or exceeded capacity aborts the complete unit. A permitted non-validating maintenance change requires durable invalidation first. Never accept an invalid business effect merely by setting dirty. Preserve standard 8 records / 4 writes and expanded 10 / 5, each 8 entity types and 65,536 bytes. Consumer projections and membership count against these limits. At saturation, reject or redesign separately. Never split an atomic transition. Meter additional native metadata independently.

This yields an induction argument. At the audited base the protected set equals the consumer's independent classification. At each serialized step, all unchanged dependencies retain that result. For the changed closure the approved validator supplies the complete replacement, and native enforcement compares the actual effects before the same commit. Aborts preserve the prior state. Invalidation cuts the chain. **If the validator omits a reverse dependency, native agreement with its plan cannot save the proof.** Unsupported dependencies, including mutable external facts and time-based transitions, must remain independently verified or exclude the scope. Represent future obligations explicitly before their deadlines.

| Writer or channel | Required disposition before optimizing |
|---|---|
| Bound local units, multiple sessions | Same trusted owner, manifest and transaction protocol. Stale revision, deadlock, serialization conflict or stale fence aborts. Re-read and validate anew after confirmed abort. Independent owners or stores are outside v1. |
| Ordinary CRUD, direct providers, deletes, registry replacement, legacy units, nominal reads with side effects | Deny in the covered scope unless routed through the identical guarded kernel. Current ordinary-write permission is insufficient. Reject unsupported deletes, cascades and registration changes. |
| Replay, recovery, delayed events and operator actions | Reconcile durable application identity, prior effects, current authority and action progress. Apply any new effect through the same protocol. Preserve reopenings. Never infer idempotency from a unit ID. |
| Import, bulk load, seed, backfill, truncation, raw SQL, file conversion and cross-store work | Deny while qualified. Close admission, drain, commit dirty and independently confirm it before enabling maintenance. Revoke maintenance access and audit the whole resulting image. A partial import stays isolated. |
| DDL, policy, role, login, configuration, binary or protection change | Same pre-invalidation and controlled exclusion, including old sessions and prepared work. Refuse mixed writers. Unexpected effective drift or possible access between checks defeats continuity even if grants are later restored. |
| Replication apply, bypass roles, unrestricted functions, disabled triggers, alternative administrative channels | Exclude or disable and verify before enrollment. If the operator cannot establish exclusive control throughout the interval, bounded admission is unavailable. |
| Backup, restore, migration and replacement | A paused copy is evidence only. Keep the source protected. A replacement never inherits a qualified head. Follow §6. |

The designated database administrator controls privileged channels. The release owner must independently review role and session inventories, deployment identities, authorized change records, physical provenance and observed post-change grants against the approved manifest. Retain sanitized before/after evidence and audit results in existing controlled records. Enrollment requires an enforceable exclusion procedure even while processes are offline. Sampling current privileges cannot prove past exclusion. A privileged operator able to replace data and proof together is outside this guarantee. Without trustworthy continuity, require strict audit under re-established authority or quarantine. No new service is assumed.

A normal owner change alone need not invalidate a qualified head. Verify the previous lineage under a fresh fence, compare the current trusted manifest and protection evidence and issue a new observation. No old handle survives. On planned invalidation, stop new observations as well as writes, revoke existing handles, drain and lock the barrier before committing dirty. If acknowledgement is lost, keep maintenance and admission closed pending independent readback.

## 5. Lifecycle and sequences

Coverage and native recovery state are orthogonal. Native retirement, quarantine and owner loss always take precedence.

| State | Entry and allowed exit |
|---|---|
| Unqualified | New, legacy or opted out. Strict admission only on supported stores. Explicit enrollment starts qualification. |
| Qualifying | Exclude all writers. Build the baseline from one stable image. Publish qualified only after atomic installation and independent readback. Interrupted work has no authority. |
| Qualified | Valid baseline plus covered commits. A restart still needs a new observation. Invalidate on loss of continuity. |
| Recovering | Serving closed. Resolve verified work under exclusive application admission. Each mutation revokes the observation. Repeat verification before readiness. |
| Dirty / maintenance | No optimized reads or admission. Migrate or repair only with specific authority, then fully qualify a new generation. |
| Quarantined / retired | No normal admission. Resolve origin, authority and integrity through the native lifecycle. No automatic transition back to service. |

### Initial qualification

```mermaid
sequenceDiagram
  participant C as Consumer auditor
  participant N as EntityManager
  participant P as Store
  N->>P: Fence, drain and inspect under exclusive maintenance
  P-->>N: Exact inventory and paused snapshot identity
  N-->>C: Complete authoritative snapshot
  C->>C: Validate invariants and rebuild membership independently
  C->>N: Audited baseline bound to snapshot and policy
  N->>P: Recheck barrier and atomically seal exact baseline
  P-->>N: Confirm commit and read back under retained pause
  N-->>C: Qualified head or refusal
```

Compare every projected row, reverse reference and expected absence in both directions. Build large baselines only in a durably ineligible state with complete final comparison and atomic publication. Missing pages, unknown writers, unresolved contradictions or audit limits forbid sealing. Valid outstanding work may exist at an ordinary base. Initial restore retains its stricter requirements.

### Normal write

```mermaid
sequenceDiagram
  participant C as Approved consumer
  participant N as Native unit
  participant P as Store
  C->>N: Single use approval, guards, bounded effects and expected head
  N->>P: Begin and lock fence, head and records
  P-->>N: Current identities, revision and full guards
  N->>P: Apply effects and compare actual change set
  N->>P: Advance head, revalidate and commit together
  alt Confirmed and validated
    N-->>C: Confirmed receipt
  else Abort or uncertain outcome
    N-->>C: Exact certainty and reconciliation requirement
  end
```

### Ordinary restart

```mermaid
sequenceDiagram
  participant C as Consumer
  participant N as New owner
  participant P as Store
  N->>P: Verify native admission, acquire epoch and pause
  N->>P: Check lineage, protections and qualified head
  loop Until native exhaustion
    N->>P: Read next ordered page under same barrier
    N-->>C: Provisional keys and dependencies
  end
  C->>N: Finish traversal under retained pause
  N->>P: Confirm same head, fence and scope
  N-->>C: Verified empty, outstanding work or refusal
```

Keep write admission closed from drain through the final readiness decision. Use one stable native snapshot or a verified immutable paused interval with identical generation, owner, scope and revision checked on every page and at finish. Traverse an exact ordered active index by key, with an opaque single-consumer cursor, up to 64 entries plus one lookahead per page and a declared byte limit. Reject gaps in cursor continuity, duplicates, unordered keys, inconsistent totals, overflow and abandoned pages. No user offset, count-only answer, hidden historical sort or truncated success. Compare each returned key with its authoritative current dependencies. Empty still needs an index probe. Recheck current privileges and independent admission gates before releasing the pause. Never consume a verified result after release.

### Crash and recovery

```mermaid
sequenceDiagram
  participant C as Recovery controller
  participant N as New owner
  participant P as Store
  N->>P: Reacquire, pause and verify actual committed state
  N-->>C: Complete outstanding keys or strict fallback
  C->>N: Request guarded reconciliation of original intent
  N->>P: Read durable identity and effects
  P-->>N: Current guarded records
  N-->>C: Verified observations
  C->>C: Classify applied, absent or ambiguous
  opt Authorized repair with serving still closed
    C->>N: End pause and submit a fresh covered unit
    N->>P: Commit action progress with affected state
  end
  N->>P: Retain or reacquire pause and verify before readiness
  N-->>C: Final evidence or refusal
```

Process only the verified work plan under an exclusive recovery gate. After ending the pause, each action requires fresh guards and current authority. Re-enumerate after changes before readiness. Bound retries and account for all passes. Unresolved or ambiguous work blocks unrestricted readiness. Only an independently approved policy may permit restricted service. External execution is never inferred safe to repeat.

## 6. Restore, refusal and compatibility

### Restore and fresh enrollment

```mermaid
sequenceDiagram
  participant C as Authorized controller
  participant S as Original source
  participant T as Restored target
  C->>S: Pause and match authenticated backup to current source
  C->>T: Restore into empty target with fresh incarnation in quarantine
  C->>T: Verify full image and consumer prerequisites read only
  C->>S: Retire at exact origin, withdraw rights and verify
  C->>S: Select this exact paused target once
  C->>T: Independently verify selection and admit explicitly
  T->>S: Fresh owner verifies original retirement and selection
  C->>T: Full requalification before any coverage admission
```

Keep both barriers and prohibit serving throughout. Before retirement require a full source audit, exact backup equality and zero unresolved initial-admission obligations. Preserve authenticated source anchor, backup ID and archive digest. A newer source commit makes the old image ineligible. Match trusted endpoint and TLS policy, observed database and schema identities, store, inventory and fresh physical incarnation. Discard copied coverage authority during explicit provisioning. Quarantine allows verification only.

Retirement and immutable selection occur at the original source. Target activation is a separate transaction. An interruption may leave no writer. Reconcile only the same selection with positive readback. Close verification-only contexts and acquire a fresh normal owner. An admitted restart still checks the original online authority. No alternate target, automatic source revival or ordinary startup selection. A same-identity rewind of both state and proof cannot be diagnosed from that store alone. Suspected uncoordinated restore or lost provenance means quarantine.

| Reason family | Required response |
|---|---|
| Unsupported, opted out, missing legacy baseline | Use existing strict admission if the store is independently compatible. No silent provider switch or implicit enrollment. |
| Dirty, stale generation, changed policy or incomplete traversal | Refuse optimized use. Discard observations. Re-establish trustworthy authority and perform full strict reconciliation or stay closed. Never treat timeout as empty. |
| Forged capability, protection mismatch, unexplained missing installed head, corrupt membership or unknown writer | Deny the attempt. Isolate a suspect store, establish cause and restore trusted controls before full audit. An unauthenticated request cannot itself mutate the head. |
| Lease expired, owner lost, fence changed, conflict or confirmed pre-commit abort | Revoke affected handles. Only positive abort evidence permits a fresh attempt after reacquisition and revalidation. In-flight submissions with unknown outcomes follow the next row. |
| Commit reply lost, malformed post-commit result or process death | Preserve existing `E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN` and `E_ENTITY_LOCAL_UNIT_RESULT_UNCERTAIN` distinctions. Reconcile durable business identity, effects and head. An advanced revision alone cannot identify a particular commit. No blind retry or notification-based decision. |
| Source unavailable, wrong origin, competing target, partial migration or incompatible installed format | Quarantine. Inspect durable state with independent authority. Full data inspection alone cannot confer ownership. |

Proposed verification result discriminants are `_decision` (verified, strict_required, reconcile or quarantine), `_reason` (ok, unsupported, unqualified, dirty, stale, incomplete, capability, protection, integrity, fenced, conflict, uncertain or origin) and `_effect` (none, aborted, committed or unknown). Only verified with ok may convey a complete observation. An unknown value refuses admission. Preserve the underlying sanitized native error. A verified nonempty set is a successful observation requiring consumer disposition. Never return success on a failed check.

**Upgrade proposal.** Negotiate exact provider, format, policy and feature versions at trusted binding. Preserve old defaults, envelopes, receipts and migration checksums. The existing physical inventory is closed. New logged metadata, membership protection, role separation, fingerprints, backup checks and retirement grant withdrawal require an explicitly reviewed additive migration and compatible verifier. Do not insert objects into an existing v4 layout behind its back. Stop writers, inspect the exact predecessor, persist ineligibility before opening maintenance channels, install atomically and verify committed structure and ACLs independently. For a legacy store with no head, maintain exclusive offline quarantine until the new unqualified format is confirmed. Full qualification is mandatory even on an empty store. Startup never migrates or repairs.

**Rollback proposal.** Close admission, drain, revoke handles and durably invalidate under the current format. Read back before enabling a compatible strict-only writer. Reconcile all records and ownership, then verify grants and readiness. Keep committed business effects and provenance. An old binary unable to recognize the installed objects must refuse. No destructive downgrade, old-copy substitution or flag-only downgrade. Unknown newer formats and mixed-version access stay closed.

SQLite retains its existing strict file, durability, ownership and recovery behavior. A bound file handle cannot attest restart identity. Other providers retain their existing capabilities. Each would require independent qualification of identity, atomicity, complete writer interception, exclusion and replacement detection. No automatic conversion, fallback database or portability claim.

## 7. Costs and falsifiable budgets

**Historical observations used to prioritize the work.** Matched synthetic Mac starts on the inspected descendant, five accounts and 39 operations. The comparison reused work within an audit. Neither lane used this proposal.

| Metric | Strict | Prior within-pass comparison |
|---|---:|---:|
| Clean SQL / median readiness | 29,367 / 6.709 s | 16,380 / 4.099 s |
| Two review items, SQL / median | 62,488 / 19.991 s | 36,514 / 10.874 s |
| Qualification per pass / recovery phase with two items | 17,848 / 19,096 | 4,861 / 19,096 |
| Additional SQL per terminal item, 10–100 | 391 | 40 |

Five samples per median. Only three comparison recovery starts finished below 11 seconds (9.130–16.185 s). At 37 terminal items the first review marker added 19,783 statements (16,300 to 36,083), triggering global discovery and requalification. With ten terminal items the comparison used 15,220 / 28,560 / 78,585 statements at 5 / 25 / 100 accounts. At 100, claiming alone cost 20 enumeration + 37,368 for two views per account + 12,700 fenced updates = **50,088**. Coverage alone removes none of those claims. A consumer must separately prove that current authority can be separated from historical record attribution.

**Conditional end-state model.** Qualify Startup Batching in isolation with strict admission, account claims and the write path held fixed. The end-state figures combine several changes and cannot be assigned to batching or the coverage head alone. Original active store, fixed inventory of 20 layouts, twelve required bindings, two managed readers, zero outstanding items, no restore and no per-account claims. These are proposed allocations for a future matched trial, including consumer expenses. They are neither measurements of v1 nor a provider SLA.

| Phase | SQL | Local ms | Necessary condition |
|---|---:|---:|---|
| Process and listener | 0 | 1,200 | Fixed startup work |
| Provider and schema | 72 | 150 | Four batched inventory checks × 18, all layouts and grants checked |
| Owner | 16 | 100 | Same active topology and full fence acquisition |
| Bindings | 60 | 150 | Twelve × five after consolidating redundant probes, preserve masks and capacity |
| Evidence and discovery | 60 | 150 | Three 20-call equivalents for head, empty indexed page and closing check |
| Final gates | 7 | 100 | Recheck eligibility, policy and owner |
| Managed reader setup | 185 | 350 | Replace 240 inventory calls with covered eligibility under a separate consumer design |
| **Total** | **400** | **2,200** | No closed history or unaffected account rows for business verification |

Retaining 1,123 binding statements gives **400 − 60 + 1,123 = 1,463**. Retaining all 425 reader statements adds 240 and their scans. The measured fixed portion was 7,696 before dynamic qualification and recovery. Report each missed assumption. Never remove checks to meet the allocation. Measure first-use work, metadata rows, nested SQL, driver round trips, locks and buffer visits separately.

Let *A* denote accounts or equivalent parents, *H* terminal history, *U* open keys, *D* affected dependency groups and *W* actual repair units.

- **Ordinary.** At fixed layout, role and session counts, zero business rows from *A* and *H*. One indexed empty probe plus bounded metadata. Budget an index descent and one leaf probe per empty domain, then measure all additional physical pages. Charge actual index height, visibility checks, bloat and dead pages. A constant statement count with growing scan work fails.
- **Recovery.** First estimate **400 + 20 × max(0, ceil(U/64) − 1) + 40D + 40U + sum(unit costs)**. Allow 150 SQL per simple repair initially. Two open items in one group with no repair give 520. Add 250 ms per extra page, group or item and 500 ms per simple repair. Price additional passes, retries and dependency fan-out explicitly. Expect one visit per active key plus lookahead, indexed affected records and the actual *W* read/write sets. Repeated passes or broad fan-out can exceed this model.
- **Fallback.** Budget one extra 20-call rejection probe where safe, then matched strict controls above and a provisional 10% median time allowance. Full audit scales at least with *A + H + U*, plus reference checks and repeated scans. Restore and migration require full image and authority work. Never release on timeout.
- **Writes.** Serialize on one head. Account for added locks, contention, write amplification, WAL, index maintenance, bytes and retained metadata. Long transactions, a hot singleton, insufficient effect slots or consumer validation that rereads history could erase startup gains. Measure throughput and tails before proposing partitioning.

## 8. Independent acceptance and decisions

**Future scenarios only.** An independent reviewer reconstructs invariants and exact outstanding keys from authoritative rows under the same pause, without using the proposed head, incremental classifier or membership index as an oracle. Compare both set differences, every dependency, decision and effect before and after each fault. Retain pinned source, binary and fixture identities, role matrix, input seed, transaction outcomes, plans and sanitized counters. Any false eligible result, missed obligation or premature readiness fails the design.

| Later qualification lane | Required evidence |
|---|---|
| Baseline and changes | Empty and populated stores, equal-count key substitution, undeclared relation, reverse-reference deletion, reopened and blocked work, missing/extra projections, stale policy, copied and forged evidence. Refuse any unsupported proof. Demonstrate the limit with a deliberately incomplete validator caught by the independent oracle. |
| Enforcement | Exercise every §4 channel with permitted and denied roles, direct DML, bypass attempts, omitted finalization, unexpected indirect writes, grant then revoke, trigger drift, old binary, mixed sessions and concurrent owners. Observe actual denial, atomic advancement or confirmed pre-invalidation. Require evidence of exclusion during downtime. |
| Crash and concurrency | Stop before and after each effect, head update, COMMIT submission, acknowledgement, recovery action and ownership handover. Include capacity, expiry, conflict, stale cursor, skipped page, same-key replay and unavailable verifier. Prove all-or-none state, no duplicates, no lost obligations and no reused receipt. |
| Restore and versions | Older backup, copied head, unavailable source, two racing targets, changed origin, interrupted retirement, selection, activation, migration and downgrade. At most one eligible writer. Verify strict PostgreSQL rollback and unchanged SQLite behavior with opt-in absent and unsupported requests refused. |
| Scale and resource use | Independently cross *H* = 10/100/1,000 (1×/10×/100×), *A* = 5/25/100, *U* = 0/1/2/4/64/65/129 and shared versus distinct dependencies. Add 1k and 10k parents as design limits only. Include churn and skew. Alternate strict and proposed starts on equivalent images. Record all samples, medians and sufficiently sampled tails. Inspect actual plan loops, rows visited/returned, pages read/hit, spills, bytes, round trips and first requests. Reject hidden counts, global sorts or materialization proportional to closed history. |
| Consumer gate, separately owned | Preserve live grants, revocation, actor and scope checks, historical identity, balance = prior + credits − debits, holds = outstanding reservations, nonnegative availability, exact receipts, usage and charge correspondence including zero charge, and no redispatch. Preserve eligible List at 2 SQL / 1 lease and serial Open at 6 / 3, including first use. Preserve login, signed continuation, cancellation, duplicate, replay, pending and stale-result behavior. No delayed verification. |

**Conditional coverage proof.** If the residual continuity decision justifies this capability and a separate approval is recorded, estimate 5–8 engineering days for an isolated XNode-only PostgreSQL proof with one fresh store, one native writer, one neutral loan transition, one active index, one serialized head and one prohibited direct writer. Require an independent full comparison, commit omission, crash on both sides of commit, privilege denial, stale owner rejection, restart and dirty fallback. Stop if existing role and protection rules cannot support interception. This proves only that narrow case. Allow a further 5–10 days for adversarial concurrency, migration, restore and scale evaluation, contingent on feasibility. Estimates exclude consumer adoption, release and operations.

**Decision gate.** Review the XNode-only batching design first, including which checks can share evidence and which require a fresh check. Review ownership equivalence and discovery separately with the consumer owner. Revisit the coverage design only for a documented residual gap, with explicit agreement on writer exclusion, restore freshness, independent validation and acceptable write cost. Keep strict admission pending the relevant evidence and decisions.
