# Issue #76 — P4 evidence mapping and minimal qualification plan

**Review Candidate — Not Approved. Phase 1 inspection/planning only.**
Accountable engineering owner: Yehudit-Miryam. Date: 2026-11-29.
No implementation, dependency installation, database startup or new runtime
qualification has been performed. No task branch has been created.

## Verified authority, ownership and accepted source

- Effective collaboration authority: effective-1; complete v0.4 policy at
  `29dafc363864f03ee0987c455624f44f694d48bf`, SHA-256
  `00843da0bb54e96a2a5cd20d13610dc1477a7acf10e5d91fa241dfb282119256`.
  Later authenticated owner/U1 decisions resolve the historical freeze banner.
  The existing #72 repository-owned specification/evidence exception applies.
- Approved specification: Router `a544f50ea48217afc55dbf780e88bd1493e43499`,
  `docs/postgresql-persistence-spec-v0.1.md`, read completely, including §9/§10.
- P1/P2/P3 Issues #73/#74/#75 are closed with explicit owner acceptance.
  P3 acceptance: [7257841420](https://github.com/AimeVerse/aime-operations/issues/75#issuecomment-7257841420).
- Xnode accepted integration `894addd41b30926c75789740c14f682b8bc0f473`, tree
  `991f6e80e508979cb0c6808266ec76b55177ea82`; merge parents are accepted P2 and
  reviewed PR4 head `6067d90fdd39dd1db937543775a7b8698a374cdf`.
- Router accepted integration `956e85006c8514569d9e7a9af190d7dfab4e5dc5`, tree
  `553b108b45b2f8a9344c27cb5f0c332794a2542e`; merge parents are approved Router
  base and reviewed PR33 head `8c306e6e73cccd261d92fe11f479796905f61981`.
- Both merges have exactly their reviewed PR trees. Compared with qualified
  implementation commits Xnode `35a55632aaf72a726c8f47293856d238a260c5d2` and
  Router `afae3c8cd2fde40eb610bbd140b9e0fb72ba0e00`, all differences are docs.
  Production code, tests, definitions, scripts and dependency locks are identical.
  See `evidence/source-equivalence.json`.
- Main refs remain Xnode `86908bbfc89991a304306bdc43e428b37659034d` and Router
  `7696a1c113b248e3067dd4575d4e47f0f1829fd5`. Independent detached planning
  clones are clean; original checkouts/artifacts were not synchronized or changed.
- [CLAIM](https://github.com/AimeVerse/aime-operations/issues/76#issuecomment-7257932201)
  saved/read back; Issue76 OPEN / status:in-progress / executor:codex; accountable
  assignee unchanged. Project synchronization is **UNVERIFIED**: connector listing
  unsupported and gh unavailable. No label toggle, dispatch or workflow repair.
- Active #33 cloud staging and #51 XAgent integration remain separate. No changes
  to their services, deployments, sources or claims are proposed.

## Existing evidence eligible for reuse

These are accepted historical executions, not new P4 passes. Raw local TAP
digests match their committed receipts. Existing package and sealed-release
manifest identities also match; the previous owned PostgreSQL fixture is stopped.

| Ref | Existing evidence | Actual historical result | Reuse boundary |
| --- | --- | --- | --- |
| E1 | [Final P3 receipt](https://github.com/AimeVerse/xai-router/blob/956e85006c8514569d9e7a9af190d7dfab4e5dc5/docs/postgresql-retirement-backup-binding-qualification.json), four source/installed Node22/24 SDK lanes | Each 420 PASS / 0 FAIL / 1 SKIP | Mixed-backend SDK suites; map individual IDs, never call all 420 PostgreSQL or all 420 SQLite. Accepted production/test/dependency bytes match. |
| E2 | Same receipt, installed Router PG/business/writer/restore/SQLite-selection/release-authority lane | 39 / 0 / 0 | Strong integrated PG coverage and direct SQLite smoke; not the complete equivalent business scenario matrix. |
| E3 | Same receipt, focused native v4 and stale-backup regression | 15 / 0 / 0 and 1 / 0 / 0 | Overlap E1/E2; no aggregation. Includes clone competition, obligations and approved-backup provenance. |
| E4 | [Earlier v4 receipt](https://github.com/AimeVerse/xai-router/blob/956e85006c8514569d9e7a9af190d7dfab4e5dc5/docs/postgresql-router-v4-qualification.json), 11 broad SQLite families | 504 / 0 / 0 | Explicit unchanged-source reuse chain retained. Later runtime differences are PostgreSQL-only; native binary differences are recorded. This is not a fresh P4 execution. |
| E5 | Accepted [P1](https://github.com/AimeVerse/aime-operations/issues/73#issuecomment-7186815433) / [P2](https://github.com/AimeVerse/aime-operations/issues/74#issuecomment-7199176168) receipts | P1 packed22/24 each 62/0/1, SQLite216/0/0; P2 installed22/24 each166/0/1, SQLite230/0/0 | Provenance/history; relevant assertions are also exercised by E1. Do not sum superseded/overlapping lanes. |

E1–E3 source-built archive SHA-256:
`65e38745d95668761c1e3c0c249d762171e8f859490fe38a36aa3e3a5c38bf9c`.
Consumer lock: `9b17228c144e9d8abf391806e9220be6cac6a25c8f941a034339a3450ec7b482`.
Sealed release: `25114da44c326e04c1e48cc7046b7ddae85fb223b92dff9af67a8c9b132b59cd`.
E4 raw TAP SHA-256: `0211b5e4ab39b940344021a5641caedc2f417787094181d549ca28071894097a`.
The only approved compatibility skip is unpaired UTF-16 surrogate **SQLite key
parity**. E2 nested index enum metadata creates no additional exception.

## Complete mandatory mapping

I1–I9 denote the nine acceptance bullets in Issue76, in order. G01–G14 map
specification §9; G15 maps Issue76's final reporting gate. All new execution
below is **PENDING OWNER PLAN APPROVAL**, never PASS.

| Gate / Issue row | Existing evidence and inspected assertions | Remaining qualification work |
| --- | --- | --- |
| G01 Configuration/identity — I1 | E1 `postgresql-review`, `postgresql-pool`, `postgresql-schema`; E2 `PostgreSQLRouter` and `PostgreSQLSQLiteSelection`: wrong/unavailable/schema/selection/no fallback | Paired native-profile configuration negatives and controlled restart in the final P4 artifact; verify no replacement/SQLite fallback files. Reuse provider detail. |
| G02 CRUD/scope/query/value/Hash — I2 | E1 both conformance paths, `postgresql-provider`, `postgresql-values`, schema/review and Hash tests: null/absence/JSON/bounds, exact count, stable pages, operators, unique/append-only | Reuse covered provider assertions/versions. Include business reads/Hash/tenant checks in the shared scenario oracle; no new query language. |
| G03 Schema lifecycle — I2 | E1 `postgresql-schema`, local-unit and v4 migration cases: init, v1–v4, interruption/uncertain readback/physical protection; SQLite legacy tests | Reuse exact unchanged DDL/checksums and regression results. New environment bootstrap verifies identity/ledger/settings; no v5 or schema change. |
| G04 Binding/authority/capacity — I2 | E1 `local-unit`, `hash-local-unit`, durability, PG local-unit/review/fence: app/env/store/remote/expiry/capacity, aliases, Hash and post-COMMIT validation | Paired Router expanded-audit/business bindings using existing entities and profiles; standard/expanded exact limits and receipt rejection remain assertions. Generic cases reused. |
| G05 Atomicity/concurrency/rollback — I3 | E1 actual multi-process expected/absence/unique conflicts, independent units, pool behavior, deadlock, lock/acquisition timeout, pre/post-COMMIT faults | Shared Router business insufficient-funds and independent-account races; actual multi-client PG; per-stage rollback/unknown-outcome cases. Do not repeat covered generic deadlock matrix unnecessarily. |
| G06 Financial equivalence — I4 | E4 rich `AtomicGeneration`; E2 PG payment/generation/refund happy/replay paths; inspected same repository/business wiring | Same deterministic admission/reserve/settle/release/refund workloads on both engines, integer bounds, ledger/projection/usage/pricing invariants and changed-price recovery. This is a primary gap. |
| G07 Idempotency/crash/uncertainty — I4 | E1 actual commit/corrupted response/process-death; E4 detailed SQLite business faults; E2 one PG uncertainty/dispatch-loss case | Paired duplicate/conflicting payloads, concurrent duplicates, dropped acknowledgement, death after intent/result/before settlement and uncertainty. Exactly one persisted effect, retained obligations, no blind external replay. |
| G08 Signup/authorization/key lifecycle — I5 | E4 signup/API-key suites; E2 native PG signup/login/key/CRUD smoke | Paired signup conflict and incomplete-ack reconciliation, user/account isolation, wrong/ordinary/absent JWT and cross-tenant access, key revoke/readback/dispatch recheck. No orphan rows or credential disclosure. |
| G09 Payment/refund/recovery/audit — I4/I5 | E4 ingestion/allocation/refund/reversal/operator recovery; E2 PG basic capture/allocation/refund | Paired verified webhook replay/out-of-order/conflict, allocation once, compensation/history, operator authorization/recovery and expanded audit. Same existing business rules and original 18 entities. |
| G10 Ownership/fencing — I6 | E1 owner/fence and E2 all-18 policy: one writer, dedicated-session loss with pool surviving, stale epochs/barrier, real restarts | Reuse mechanisms; final paired paused-owner/second-owner/crash/restart scenarios. PG-specific advisory/epoch/source gates remain PG-only, not SQLite retrofits. |
| G11 Durability/readiness — I1/I3/I6 | E1 actual writer settings, uncertainty validation and startup failure propagation; E2 readiness withdrawal/reconciliation | Paired financial failure→unavailable→controlled recovery transitions in final candidate. No availability-as-absence, false rollback, automatic replay or receipt substitution. |
| G12 Backup/restore — I7 | E1 native backup and v4; E2 PG encrypted restore with financial data and four safety cases; final SQLite smoke has zero-grant data | Paired non-empty financial backup/restore, authenticated/tampered/partial/wrong-target/quarantine checks. Run relevant existing `SQLiteBackupRestore` negatives missing from E4; reuse exact PG safety evidence and recheck current-artifact recovery linkage. No new recovery protocol. |
| G13 Runtime/packaging/setup — I7/I8 | E1 clean source/installed consumers and public types; E2 sealed-package substitution; E4 no-network | Fresh source-pinned accepted-merge package/release identity, fixed dependency graphs, type/import/startup smoke, private fixture guard and cleanup/runbook. Reuse kernel executions only if compiled/runtime identities match. |
| G14 SQLite/legacy/gateway/QA regression — I8 | E1 legacy/lifecycle; E4 11 SQLite families; E2 release substitution/direct SQLite | Focused missing `RouterAtomicIntegration`, `FinancialIntegrity`, `AtomicAuditCapacity`, `SQLiteBackupRestore`, relevant release/gateway and offline QA contracts. Deduplicate reused test IDs. QA runner proof incompatibility below must be resolved by test-only current-format harness, not bypassed. |
| G15 Final report and owner gate — I9 | Accepted P1–P3 receipts and owner decisions | Publish exact per-backend/test-ID P4 matrix, reused/new/skip/unverified distinctions, commands/log hashes/packages/limits; link final report from #72; independent review and owner acceptance. #72/#76 stay open. |

## Minimal execution after approval

1. **Freeze identities and prepare a new disposable environment.** Keep both
   accepted detached source snapshots; create scoped task worktrees only after
   approval. Build the SDK from accepted Xnode identity and seal a new Router
   candidate from accepted production code plus qualification-only files. Record
   accepted SHA, harness SHA, full source/dist maps, archive, lock, release and
   native binary digests separately. Reuse existing full SDK executions if the
   relevant bytes/dependencies/assertions match; run build/public types/import/
   startup smoke on the newly installed artifact. No four complete SDK reruns by
   default solely because documentation/merge identity changed.
2. **Add one shared paired business scenario fixture/oracle.** The storage setup
   differs; business scenarios/assertions are shared. Use existing
   `RouterBusinessStore` closed factories, `AtomicFinancialRepository.open`,
   `composeAtomicServices` in `AtomicStoreComposition.ts`, native SQLite/PG
   compositions and current services/modules. Seed through authorized synthetic
   signup/payment/native APIs. Do not port the old SQLite harness's ordinary
   Account/Ledger CRUD seed into protected PG or bypass the 12 unit-only policies.
3. **Execute only gap families from G01/G04–G12.** Baseline financial transcript;
   concurrency/balance limits; duplicate/conflicting work; unknown commits and
   actual child-process crash/restart; identity/tenant/key denial; payments,
   refunds, operator audit; financial backup/restore. Reuse existing assertions
   and supported native `_fault`/phase hooks in test composition; no new
   production testing APIs or duplicated transaction/business implementation.
4. **Run the selected missing regressions/QA and final artifact smoke.** Keep
   historical SQLite504 as reused evidence when its identity proof remains valid;
   run missing families and affected current-artifact paths only. Any new fixture
   changes invalidate only relevant evidence, not unrelated accepted lanes.
5. **Reconcile/report/cleanup.** Independent readback of persisted effects and
   full records/receipts, per-backend named test results; verify no active fixture
   clients/DBs/roles/listeners before removing/stopping only task-owned resources.
   Prepare qualification-only Draft PRs/evidence, HANDOFF #76 and link final report
   from #72; stop for independent review/acceptance, no merge/closure.

### Test oracle: equivalence without weakened assertions

Use the same logical input identities, synthetic keys, prices and bounded
provider/payment transcripts. Use existing clock injection where available;
validate generated times and bcrypt semantics on each backend. Record raw
backend results and full persisted records, exact integer subunits, immutable
price plans, operation/ledger/usage/payment/audit relationships and external
invocation counts. Each backend must pass its own complete expected-record,
receipt/durability/Hash and recovery assertions before cross-comparison.

Cross-comparison excludes only explicitly listed physical fields (SQLite inode/
path versus PG OID/incarnation), genuine generated metadata and bcrypt salts;
their correctness/preservation is independently checked, not ignored. Map any
generated logical IDs bijectively and check all references; do not erase missing
records, financial differences, receipt identities or pricing fields. Compare
full required logical values/relationships, not only hashes. Controlled barriers
make race preconditions reproducible; valid race winners are checked as the
contract permits, not forced equal by deleting inconvenient results. No new
compatibility exception beyond the accepted surrogate-key deferral.

### Two concrete tooling gaps

- `xnode/tests/postgresql-fixture.mjs:22–30` currently recognizes only Issue73/74/75
  cluster markers. A test-only extension for an exact Issue76 marker/path/version/
  port is necessary; retain fail-closed identity checks before any CREATE/DROP.
  Add guard negatives and then a real positive bootstrap. No runtime provider,
  migration or role-policy change.
- Independent Router QA main is pinned at
  `60f71404fff1b911fb49ce6d19ac00f91858e4eb`. Its
  `scripts/prepare-router-spec.mjs:16–29` requires a nonempty diff limited to the
  two old PR14 conversation files and the older npm-only source-manifest format.
  It cannot directly prove this P3/P4 candidate. Run unchanged offline/billing/
  proof consumer regressions as their own scope, then use a P4-owned test adapter
  with the **existing client/wire assertions** and the Router's current complete
  source/package/release verifier for each backend. Do not disable the old guard,
  falsify its base/diff, rewrite an old sealed manifest or modify Agent product
  code. Any unresolved mandatory QA compatibility remains a reported acceptance
  blocker; no historical #58 pass is promoted to current P4 evidence.

## Proposed branches and file boundaries

Create only after owner plan approval; neither branch exists from this work.

| Repository | Task branch / base | Proposed files |
| --- | --- | --- |
| Router | `codex/issue-76-cross-backend-qualification` / accepted `956e850...` | New `server/test/CrossBackendQualification.test.mjs`, `.fixture.mjs`, `.worker.mjs`, data-only scenario/oracle fixtures under `server/test/fixtures/cross-backend/`; small test-harness reuse changes only as needed; source-archive integrity in `server/test/fixtures/postgresql-router/package-lock.json`; current-proof QA adapter under tests; qualification runner under `server/scripts/` if existing scripts cannot compose the lanes; `docs/postgresql-cross-backend-qualification.md/.json` and runbook. |
| Xnode, narrow companion | `codex/issue-76-qualification-fixtures` / accepted `894addd...` | Only `tests/postgresql-fixture.mjs` marker support and a fixture-identity regression if needed. Reuse existing pinned pack/consumer fixtures. No provider/manager/ownership/migration production files. |

Any Draft PR targets its repository's existing `codex/postgresql-support`.
No new entity definitions or changes to the approved 18-entity inventory, UI,
Developer Console, production `src/**`, architecture, dependencies/versions,
financial contracts or v1–v4 DDL. If a product defect or mandatory assertion
mismatch requires changing those baselines, stop and report the exact finding
for owner direction; do not weaken assertions or silently expand this plan.
No Router Test Agent/ADK product PR or third integration branch is proposed.

## Reproducible reference environment

- Native isolated Darwin-x64 reference, as already qualified; no Docker/Linux
  PASS claim. Specification permits Docker **or isolated setup**. Multi-host HA,
  performance, power-loss, PITR and production RPO/RTO are not qualification goals.
- Router Node22.23.1; retain existing npm10.9.8 lock tooling, SDK compiler5.9.3 /
  Router compiler7.0.2. SDK Node24.22.3 public-type/import compatibility check;
  existing complete Node24 results remain reusable, no Router Node24 claim.
- PostgreSQL17.12 / pg8.23.1, UTF8/C, fsync/full_page_writes/synchronous_commit on;
  qualified exact pg_dump/pg_restore binaries with SHA-256. Fresh task-owned
  cluster/socket/port and per-case DBs, separate synthetic runtime/owner/
  maintenance/backup/metadata-verification roles. Never ports3001/3100 or old data.
- better-sqlite3 12.11.1 / SQLite3.53.2 / fs-ext2.1.1, existing WAL/FULL/FK and
  busy-timeout contract. Fresh private SQLite roots per scenario/process.
- Locked local source-built SDK archive, no publication/registry substitution,
  unchanged pinned dependency graphs; explicit native compilation or a separately
  recorded byte-identical qualified binary reuse. Do not claim the latter rebuilt.
- Private files/directories and unlinked plaintext scratch, credentials via
  synthetic environment references only, scrub inherited live credentials and
  retain the exact network allowlist. Only synthetic external transports.
- Each scenario runs in an isolated process; backend-specific lock/session/epoch
  and durability receipts are validated according to their accepted contracts.
  Cleanup is bounded by marker, PID, actual data directory and binary identity.

## Deliverable and stop conditions

Final evidence lists each I1–I9/G01–G15 row, backend, exact test ID, expected and
actual result, reused/new status, source/test/dependency identities, commands and
log/artifact digests. Keep historical failures and overlapping lanes separate;
any unverified mandatory row or failed assertion blocks acceptance. The approved
Unicode skip is named explicitly. Preserve canonical-source availability for PG
restart/new admission, immutable approved backup/target choice, quarantine, no
automatic repair/re-admission/target replacement/multi-generation/HA recovery.

**Phase 1 ends here for Yehudit's approval of the qualification plan.** No new
runtime tests, databases, feature branches, packages, PRs or integration changes
have been created. No production data, paid/live calls, deployment, publication,
main merge or closure of #76/#72. No implementation approval is inferred from
claiming the task or saving this review candidate.
