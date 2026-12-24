# Local managed read profile for review

The host binds an opaque capability to existing PostgreSQL registrations after native v4 owner acquisition. The ordinary EntityManager, provider and local unit APIs stay strict. The additional handle has no command entry point. This profile is limited to an isolated ephemeral loopback store and an exclusive trusted controller. Other providers continue using existing paths.

## Changes to entity-read/0.1

Version 0.2 adds a generation-specific locked-read/1 receipt. Check the native issuer, descriptor, placement, limits and required features before binding. Only host code can declare the ordered groups. References resolve text and ObjectId fields through equalities against parameters or previously declared groups. All identifiers come from verified layouts. Each discovery group is singular. The second statement repeats them, including current predicates. A change rejects the whole answer. No external work occurs on the lease. Group rows never cross the transport.

The private reader executes a fixed SELECT under SERIALIZABLE with synchronous commit. It takes a shared fence lock, locks mutable evidence rows for update and reads append-only witnesses under SSI. The adapter requires server command completion and idle ReadyForQuery. The receipt binds the full exact expectations to the committed statement transaction, generation and owner epoch. No proposed records, writes, leases, missing expectations or fabricated unit durability responses are accepted. The host must still validate complete domain records and call attest before output. This contract cannot satisfy a mutation, authorize dispatch or confirm settlement. Its linearization point is the payload snapshot. A later writer can commit before response delivery.

```mermaid
sequenceDiagram
  participant H as Trusted host
  participant M as EntityManager
  participant R as Admitted pool
  participant P as PostgreSQL
  H->>M: Bind registered scope and owner
  M->>R: Preconnect bounded readers and strict writers
  H->>P: Close database and disable logins
  R->>P: Verify TLS, roster, roles, schema, fence and generation
  H->>R: Execute fixed plan
  R->>P: Current authority and discovery
  R->>P: Repeat authority and lock complete bounded groups
  P-->>R: Acknowledged serializable snapshot
  R-->>H: Private evidence and exact read receipt
  H->>H: Validate domain rules and current generation
  H->>R: Invalidate, drain and close
  H->>P: Reopen only after all backends exit
```

## Operating envelope

2–16 dedicated sessions plus at most 16 strict writer sessions, 24 groups, up to 512 rows per group and 4 MiB total encoded evidence with a reserved envelope. These local bounds accommodate 101-row overflow probes while keeping the parallel workload finite. The payload checks counts and encoded size before aggregation. Excess concurrency fails immediately. Deadlines and abort signals suppress delivery, including after a query starts. Server timeout bounds active work. They do not interrupt an executing PostgreSQL statement immediately. A dirty session, changed membership of the physical pool, invalid registration, owner loss or a pause invalidates the generation. Restart and reverify after maintenance.

Runtime and owner roles cannot create or alter the schema. The private SELECT path uses the verified runtime role with locking privileges. Only native writer code issues DML. Trust requires exclusive control of the local administrator, runtime code and filesystem. No arbitrary administrative changes while admitted. Close readers and stop writers before reopening for role, certificate, schema, retirement, archive or restore work. Reuse strict native tooling and acquire a fresh epoch after maintenance. No authority TTL or automatic second profile. This design does not qualify an externally administered cluster.
