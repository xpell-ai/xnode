# Issue76 — strict disposable fixture qualification

Review Candidate — Not Approved. Fixture-only companion to Router P4.

Tested source: `4471e4aaa3b6ed5a5279eab04379bbe18d39bb8a`, based on accepted
Xnode `894addd41b30926c75789740c14f682b8bc0f473`. No `src/**`, schema,
migration, dependency or public runtime API changes. Older Issue73/74/75
fixtures retain their existing behavior.

Actual final real PostgreSQL result: **2 PASS / 0 FAIL / 0 SKIP**.

1. Missing/foreign marker purpose, version, directory, port, socket, PID, binary
   hash and PostgreSQL version are rejected. A fully plausible copied marker is
   also rejected by checking the actual server data directory before any CREATE
   or DROP. Independent before/after database/role inventories remain identical.
2. The exact owned PostgreSQL17.12 marker permits real provider initialization,
   add/get/count and teardown of its disposable database/roles.

The exact command, TAP/test/helper/binary/marker digests are in
`postgresql-p4-fixture-qualification.json`; Router's P4 runbook documents setup,
secure teardown and full runtime identities. This result qualifies the fixture,
not the overall Issue76 acceptance matrix. Router business/QA qualification and
independent owner acceptance remain separate gates. The accepted source-built
SDK archive has 295 dist/assets bytes identical to accepted P3.

Development logs retain the initial wrong test API and sandbox-only connection
errors, separately from the successful final execution. No historical run is
counted as a new pass. No production data, live-service changes, paid calls,
merge, publication or issue closure.
