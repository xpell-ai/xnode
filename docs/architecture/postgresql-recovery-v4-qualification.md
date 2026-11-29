# PostgreSQL recovery v4 qualification — Issue #75

> **Historical v4 checkpoint:** the subsequent final targeted recovery finding,
> correction and current evidence are in [the backup-binding receipt](postgresql-retirement-backup-binding-qualification.md).
> Original source identities and actual results below are preserved.

Review Candidate — Not Approved. Accountable owner: Yehudit-Miryam.
Implementation and scoped qualification are complete; independent review and
owner acceptance remain pending. No merge or Issue closure is authorized.

Qualified Xnode code: `76eb8802827e92a2085cd9a7c8d96b24cd87eb7d`, tree
`4cd21f8b0860cbb4d1b90114c49d499d245021d1`, based on accepted P1/P2
`5fd5d72621932aaa6ddcb2a433bd4f053c9cf369` on `codex/postgresql-support`.
Source-built archive SHA-256:
`d8597739e574f16b443cf1e3641477c0dcb84a2bd51929006c9441cdb80dea04`.
All 295 dist files match source Node22/Node24 and both installed consumers.

| Actual lane | PASS | FAIL | SKIP |
| --- | ---: | ---: | ---: |
| SDK source / Node22.23.1 | 419 | 0 | 1 |
| SDK source / Node24.22.3 | 419 | 0 | 1 |
| Installed SDK / Node22.23.1 | 419 | 0 | 1 |
| Installed SDK / Node24.22.3 | 419 | 0 | 1 |
| Native v4 focused matrix, included above | 14 | 0 | 0 |
| Final Router source-pinned consumer integration | 38 | 0 | 0 |

The sole skip is the accepted unpaired UTF-16 surrogate SQLite parity deferral.
Installed public-type checks and SDK/Router TypeScript builds pass. PostgreSQL
17.12, pg8.23.1 and existing SQLite pins are unchanged. The broader installed
SQLite lane is 504/0/0 on the explicitly identified earlier v4 artifact with
unchanged-source evidence reuse, not a claimed rerun on the final archive.

The native matrix tests transactional v3-to-v4 migration/rollback, exact legacy
checksum preservation, a real quiesced owner, immutable canonical source choice,
concurrent competing physical targets, read-only quarantine and least privilege,
actual writes/restarts, metadata tamper, source unavailability, wrong runtime
role, lost COMMIT acknowledgements, owner loss and real process death on both
sides of selection/activation commits. Uncertain commits require durable exact
readback and controlled continuation; no blind business retry. Both originally
failing Router safety assertions now pass, including financial retirement
refusal with unchanged obligations. Distinct authenticated backups still share
the canonical one-target slot.

See the [native implementation contract](postgresql-recovery-v4.md) and the
[complete Router receipt](https://github.com/AimeVerse/xai-router/blob/codex/issue-75-postgresql-router-integration/docs/postgresql-router-v4-qualification.md)
with its machine-readable JSON for exact test inventories, source/package/lock/
release identities, log hashes, historical failures and fixture cleanup. Final
documentation-only PR heads are recorded separately in the Issue75 HANDOFF;
qualified runtime/package identities above do not change with evidence commits.

Positive restart verification still requires the original source. Target
replacement/re-admission and multi-generation recovery are outside this approved
protocol. Synthetic disposable databases only; the exact owned fixture was
stopped after zero-database/client cleanup. No existing service changes, live or
paid requests, production migration, package publication, merge, closure or #76.
