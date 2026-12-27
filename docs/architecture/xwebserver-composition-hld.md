# XNode 2.2.1 — Native XWebServer Composition (HLD)

> **Review Candidate — Not Approved** · 2026-12-27 · AIME Ops [#269](https://github.com/AimeVerse/aime-operations/issues/269) · Investigation [#268](https://github.com/AimeVerse/aime-operations/issues/268#issuecomment-8126672867)
>
> Architecture: Echo / Tamir review. Future implementer: Gordy Cloud. This is a design contract, not an implementation or a release approval. Read with [Detailed Design](xwebserver-composition-detailed-design.md).

## 1. Decision in one minute

**One native owner of the primary Router HTTP listener.** XNode initializes the runtime; Router initializes and admits its business store and selects its own routing policies; XWebServer owns the HTTP server, listener, socket and upgrade resource lifecycle. Express remains the HTTP engine inside XWebServer. No second Router-owned Express app/server.

Two capabilities are introduced together as an opt-in **application composition profile**: deferred bind and explicit ordered route stack. The existing XNode boot path and defaults are unchanged. Router's existing handlers and Wormholes authorization are reused, not rewritten. Separate ingress boundaries (Sandbox webhook relay, Stage Pulse Unix socket) remain separate.

### Before

```mermaid
flowchart TD
    N["XNode"]
    X["XWebServer: default routes"]
    E["Ephemeral :0 listener"]
    R["Router PostgreSQL composition"]
    S["Business store + recovery"]
    A["Independent Express app / HTTP server"]
    W["Router Wormholes REST / WS"]
    U["Console / Onboarding"]
    N --> X --> E
    R -->|"stop XWebServer"| E
    N --> S
    R --> S
    R --> A
    A --> W
    A --> U
    classDef legacy fill:#fbe6e2,stroke:#ac4a39,color:#382020
    class E,A legacy
```

### After

```mermaid
flowchart TD
    N["XNode: runtime and modules"]
    R["Router: business composition"]
    S["PostgreSQL ownership + recovery"]
    X["Native XWebServer"]
    L["One primary HTTP listener"]
    W["Existing Router Wormholes REST / WS"]
    U["Existing Console / Onboarding"]
    P["Existing payment webhook handler"]
    B["Sandbox webhook-only HTTPS bridge"]
    Y["Stage Pulse private Unix socket"]
    N -->|"owns lifecycle"| X
    R -->|"admit store"| S
    R -->|"explicit routes and upgrade policy"| X
    S -->|"admission before bind"| X
    X -->|"owns"| L
    L --> W
    L --> U
    L --> P
    B -->|"only exact webhook path"| P
    Y -->|"private domain operation"| R
    classDef native fill:#e3f3e9,stroke:#368052,color:#163d25
    class X,L native
```

Scope is **primary PostgreSQL Router hosting**. The sidecars are not additional primary Router listeners and must not be consolidated merely to achieve a smaller listener count.

## 2. Evidence and baseline

The review is anchored to sources available in Git, not a claim that an unpublished 2.2.1 branch matches these files.

| Source | Exact identity | Observation |
|---|---|---|
| XNode reviewed main | [d128af11e44c](https://github.com/xpell-ai/xnode/tree/d128af11e44c4d96a65d727eb59b884ef45866b9) (package manifest 2.1.0) | [XNode boot](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L272-L379) loads and starts web server before XDB and entity/module graph checks. [XWebServer](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L443-L546) has its own parsers, routes, bind and terminal fallback. |
| Router #264 exact integration | [1214c35a](https://github.com/AimeVerse/xai-router/tree/1214c35afcab7ac007e3378c3c6082595aa24c8b) | [Startup](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L170-L204) creates standalone Express/HTTP, starts native XNode on loopback :0, stops native web server. [Bind/stop](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L308-L348) admits owner, binds custom listener, attaches WS and later closes both. |
| Stage-derived source | [615e9bd5](https://github.com/AimeVerse/xai-router/tree/615e9bd52727db72e82e872e5d958bab11ada66d), [XNode a7926fb9](https://github.com/xpell-ai/xnode/tree/a7926fb9d7a85fc66ecace80026db906e9d7fa1b) | Same ownership seam in pinned Git source; no access to Stage runtime. |
| Native Router precedent | [ConsolePersistence.ts](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/runtime/ConsolePersistence.ts#L157-L193) | Native XNode hosts an isolated PostgreSQL Console. The existing precedent is useful but does not prove full profile parity. |
| Existing broader host design | [15171cc3](https://github.com/xpell-ai/xnode/blob/15171cc342e6e10525317d1cb23bbdaa3f6b2d15/docs/architecture/xnode-host-composition-design.md) | A separate historical proposal to extract a minimal package. We agree with one host implementation and explicit composition; package extraction is **not** part of #269. |

The exact Gordy 2.2.1 integration branch was not verified by remote branch lookup. A 2.2.1 candidate for TLS work exists, but its ownership and scope are different. This docs-only review branch is anchored to verified main; Gordy must compare/rebase the design against his actual selected 2.2.1 baseline before implementation. The sealed #264 npm 2.2.0-rc.1 package is not asserted to be the same as these Git sources.

## 3. Responsibilities (UML component/class view)

```mermaid
classDiagram
    class XNode {
        +start(options) Promise~void~
        +startWeb(options) Promise~XWebListeningInfo~
        +stop() Promise~void~
    }
    class XWebServer {
        +load()
        +useRoutes(contributor)
        +start()
        +stop()
        -createOwnedListener()
        -closeListeners()
    }
    class ApplicationComposition {
        <<application>>
        +mountRoutes(app)
        +attachUpgrades(context)
        +assertAdmission()
        +isReady() boolean
    }
    class RouterGateway {
        +authorizeRequest(command, context)
        +authenticate(payload, context)
    }
    class BusinessStore {
        +assertWritable()
        +onOwnerLost()
    }
    class HTTPServer {
        <<Node HTTP>>
    }
    class WebSocketGateway {
        <<Wormholes>>
    }
    XNode "1" *-- "1" XWebServer : owns
    XWebServer "1" *-- "0..1" HTTPServer : explicit HTTP profile
    XWebServer "1" *-- "0..1" WebSocketGateway : registered resource
    ApplicationComposition --> XNode : starts and stops
    ApplicationComposition --> RouterGateway : supplies policy
    ApplicationComposition --> BusinessStore : admits
    ApplicationComposition ..> XWebServer : contributes routes
    RouterGateway --> BusinessStore : domain authorization
    WebSocketGateway --> RouterGateway : delegates policy
```

Public signatures in this diagram are proposed, not existing APIs. XNode remains the runtime owner; no shared application-level global singleton or second web engine is introduced.

| Concern | Owner |
|---|---|
| Core, modules, XDB/entity graph, generic settings, lifecycle | XNode |
| Express app, server creation, listen, admitted upgrade registration, tracked connections, stop | XWebServer |
| Business-store admission, readiness policy, identity, Router commands, financial correctness | Router |
| Route-specific HTTP parsing, CORS/origin/host allowlists, static assets, unknown-route behavior | Router in explicit profile |
| Reusable envelope and transport, existing authorization hooks | Wormholes; Router supplies policy |
| Separate public webhook relay / private Pulse ingress, journal/provider state | Existing app sidecars, unchanged |

## 4. Lifecycle (UML sequence)

```mermaid
sequenceDiagram
    participant C as Router composition
    participant N as XNode
    participant S as Business store
    participant W as XWebServer
    participant P as Primary HTTP and WS
    C->>N: start(application profile)
    N->>N: Core, settings, module graph
    N-->>C: runtime ready (no socket)
    C->>S: acquire owner, recover, verify
    S-->>C: admission evidence
    C->>C: load Router / auth / financial services
    C->>N: startWeb(admission, upgrade contributor)
    N->>W: build explicit route stack
    W->>W: create server; track resources
    W->>P: register scoped upgrade hooks before bind
    W->>C: assertAdmission (before listen)
    W->>P: listen once
    W->>C: assertAdmission (after listen)
    W-->>C: effective address; listener ready
    C->>C: enable domain readiness
    Note over C,P: Existing Router auth and store gates apply to requests
    C->>C: owner lost / stop: readiness false
    C->>N: stop after fencing app services
    N->>W: stop HTTP + WS
    W->>P: close and release tracked sockets
    N->>N: release owned runtime resources
```

There is no socket during module initialization or maintenance. Admission and request authorization are different: TCP bind does not confer authorization on any command. On owner loss Router immediately denies privileged work via its existing readiness policy; stop/rollback behavior follows existing profile policy rather than inventing automatic recovery.

## 5. Choices and non-goals

| Option | Result |
|---|---|
| Existing route contributors only | Insufficient: legacy parser order, inherited routes, early bind and post-bind fallback remain. |
| Opt-in native application composition | **Proposed**. Small extension in XNode/XWebServer, preserving default contracts. Allows Router to choose routes without duplicating the listening server. |
| Replace Express / remove dependency, or separate node-host package | Not needed for this purpose. Revisit only under a separate approved architecture/release decision. |
| Move all sidecars to primary listener | Rejected for now: weakens deliberate ingress boundaries and changes hosted contracts. |

- No default module graph change, new package, GraphQL/REST alternative framework, UI changes, XVM refactor, schema or persistence redesign.
- No migration of legacy SQLite or hosted/Gemini/PayPal business logic in this change. No change to #267 or the current local Sandbox exercise.
- Initial explicit profile supports exactly one HTTP listener behind existing ingress; TLS-direct explicit hosting is deferred until its contract is designed. Legacy native HTTP/TLS remains unchanged.
- No hard-coded numeric application ports; use configured binding. Temporary fixtures use OS-assigned port 0, not a hidden boot socket.

## 6. Delivery gates

| Gate | Deliverable | Authority |
|---|---|---|
| D0 | HLD and Detailed Design review, exact 2.2.1 source reconciliation | Tamir review before any code |
| D1 | XNode-only opt-in implementation and compatibility tests, isolated private branch | Separate implementation approval |
| D2 | Disposable PostgreSQL Router PoC with pinned exact SDK and synthetic fixtures; route and lifecycle parity | Separate scoped PoC approval |
| D3 | Full local Router integration and regression, native restore/rollback test | Separate integration approval |
| D4 | Release/package publication or Stage/Production migration | Explicit independent decision, not authorized here |

No Gate D1–D4 is authorized by these documents. A failing route, lifecycle, auth, store or settlement gate means stop and report, not relax readiness/authorization. Restoring the exact predecessor and independently restored disposable store is the safe rollback qualification; live data changes require a separate approved plan.

## 7. Decisions for Tamir / implementation owner

- Accept one **application composition mode** rather than two independent flags. Deferred bind and closed HTTP routing are its invariants. Are there real consumers needing a different profile? Not addressed here.
- Accept one explicit HTTP listener initially (native HTTPS/TLS unchanged in default mode).
- Accept XNode public `startWeb` API and proposed registered upgrade resource contract (detailed design).
- Agree to leave the legacy public exports, default module order/settings/HTTP behavior and existing sidecars unchanged.
- Confirm Gordy's actual 2.2.1 branch/commit before code; check overlap with #234/#242/#243 and existing package release hold.

Read [Detailed Design](xwebserver-composition-detailed-design.md) for the exact proposed signatures, failure state machine, ordering, file plan, and test matrix.
