# XNode 2.2.1 — Native XWebServer Composition (HLD)

> **Design approved by Tamir — D1 conditional on exact base verification** · 2026-12-27 · AIME Ops [#269](https://github.com/AimeVerse/aime-operations/issues/269) · Investigation [#268](https://github.com/AimeVerse/aime-operations/issues/268#issuecomment-8126672867)
>
> Architecture: Echo / Tamir review. Future implementer: Gordy Cloud. This is the approved design direction following the Cloud review; D1 XNode-only implementation is authorized under #269 once its exact base is verified. D2 and later remain separately gated. No release approval. Read with [Detailed Design](xwebserver-composition-detailed-design.md).

## 1. Decision in one minute (revised after Tamir review)

**One native owner of the primary Router HTTP listener.** XNode initializes the runtime; Router initializes and admits its business store and selects its own routing policies; XWebServer owns the HTTP server, listener, socket and upgrade resource lifecycle. Express remains the HTTP engine inside XWebServer. No second Router-owned Express app/server.

**Revised decision (Tamir architecture review): no new composition mode and no removal of native routes.** Extend the existing interfaces with (1) optional deferred web start, (2) a pre-middleware/route contributor phase alongside existing `_routes`, and (3) a pre-bind upgrade registration hook with owned cleanup. The default XNode boot, native parsers/routes, middleware and Wormholes remain unchanged. Router's existing handlers and policies are reused; Router-specific route-admission and precedence must preserve its existing exposed surface. Separate ingress boundaries (Sandbox webhook relay, Stage Pulse Unix socket) remain separate.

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
    L["Native primary HTTP listener"]
    W["Existing Router Wormholes REST / WS"]
    U["Existing Console / Onboarding"]
    P["Existing payment webhook handler"]
    B["Sandbox webhook-only HTTPS bridge"]
    Y["Stage Pulse private Unix socket"]
    N -->|"owns lifecycle"| X
    R -->|"admit store"| S
    R -->|"pre/default contributors + upgrade policy"| X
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

Scope is **primary PostgreSQL Router hosting**. Native HTTP/HTTPS configuration stays supported; the first Router PoC uses the existing single HTTP listener behind its ingress. The sidecars are not additional primary Router listeners and must not be consolidated merely to achieve a smaller listener count.

## 2. Evidence and baseline

The review is anchored to sources available in Git, not a claim that an unpublished 2.2.1 branch matches these files.

| Source | Exact identity | Observation |
|---|---|---|
| XNode reviewed main | [d128af11e44c](https://github.com/xpell-ai/xnode/tree/d128af11e44c4d96a65d727eb59b884ef45866b9) (package manifest 2.1.0) | [XNode boot](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L272-L379) loads and starts web server before XDB and entity/module graph checks. [XWebServer](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L443-L546) has its own parsers, routes, bind and terminal fallback. |
| Router #264 exact integration | [1214c35a](https://github.com/AimeVerse/xai-router/tree/1214c35afcab7ac007e3378c3c6082595aa24c8b) | [Startup](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L170-L204) creates standalone Express/HTTP, starts native XNode on loopback :0, stops native web server. [Bind/stop](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L308-L348) admits owner, binds custom listener, attaches WS and later closes both. |
| Stage-derived source | [615e9bd5](https://github.com/AimeVerse/xai-router/tree/615e9bd52727db72e82e872e5d958bab11ada66d), [XNode a7926fb9](https://github.com/xpell-ai/xnode/tree/a7926fb9d7a85fc66ecace80026db906e9d7fa1b) | Same ownership seam in pinned Git source; no access to Stage runtime. |
| Native Router precedent | [ConsolePersistence.ts](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/runtime/ConsolePersistence.ts#L157-L193) | Native XNode hosts an isolated PostgreSQL Console. The existing precedent is useful but does not prove full profile parity. |
| Existing broader host design | [15171cc3](https://github.com/xpell-ai/xnode/blob/15171cc342e6e10525317d1cb23bbdaa3f6b2d15/docs/architecture/xnode-host-composition-design.md) | A separate historical proposal to extract a minimal package. We agree with one host implementation and explicit composition; package extraction is **not** part of #269. |

Cloud source validation [HANDOFF](https://github.com/AimeVerse/aime-operations/issues/269#issuecomment-8127467307) verified TLS candidate be372ec2b6be, verification candidate a91abe06f593, combined dd889c3be248 and later Stage custody a7926fb9d7a8 (includes provider registry, managed-read exports and stricter writer admission). The exact Gordy 2.2.1 integration branch was not verified by remote branch lookup or Cloud's older checkout. A 2.2.1 candidate for TLS work exists, but its ownership and scope are different. This docs-only review branch is anchored to verified main; Gordy must compare/rebase the design against his actual selected 2.2.1 baseline before implementation, recording exact ref, SHA/tree, ancestry, worktree/concurrent changes and SDK receipt. Preserve the selected lineage's provider-registry wiring, managed-read exports and graph PostgreSQL readiness checks as applicable; no rollback or loss of these capabilities. The sealed #264 npm 2.2.0-rc.1 package is not asserted to be the same as these Git sources.

## 3. Responsibilities (UML component/class view)

```mermaid
classDiagram
    class XNode {
        +start(options) Promise~void~
        +startWeb(options?) Promise~XWebListeningInfo~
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
        +mountPreRoutes(app)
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
    XWebServer "1" *-- "0..1" HTTPServer : Router HTTP profile
    XWebServer "1" *-- "0..1" WebSocketGateway : registered resource
    ApplicationComposition --> XNode : starts and stops
    ApplicationComposition --> RouterGateway : supplies policy
    ApplicationComposition --> BusinessStore : admits
    ApplicationComposition ..> XWebServer : contributes middleware / routes
    RouterGateway --> BusinessStore : domain authorization
    WebSocketGateway --> RouterGateway : delegates policy
```

Public signatures in this diagram are proposed, not existing APIs. XNode remains the runtime owner; no shared application-level global singleton or second web engine is introduced.

| Concern | Owner |
|---|---|
| Core, modules, XDB/entity graph, generic settings, lifecycle | XNode |
| Express app, server creation, listen, admitted upgrade registration, tracked connections, stop | XWebServer |
| Business-store admission, readiness policy, identity, Router commands, financial correctness | Router |
| Router-specific ingress admission, route precedence, raw parsers, static assets and unknown-route behavior | Router contributors; native stack remains present |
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
    C->>N: start(_defer_web_start: true)
    N->>N: Core, settings, module graph
    N-->>C: runtime ready (no socket)
    C->>S: acquire owner, recover, verify
    S-->>C: admission evidence
    C->>C: load Router / auth / financial services
    C->>N: startWeb(optional admission, upgrade contributor)
    N->>W: load Router early stack; install native defaults
    W->>W: create server; track resources
    W->>P: register one scoped upgrade dispatcher before bind
    W->>C: assertAdmission (before listen)
    W->>P: listen once
    W->>C: assertAdmission (after listen)
    W-->>C: actual bound address after all binds/admission
    C->>C: enable domain readiness
    Note over C,P: Existing Router auth and store gates apply to requests
    C->>C: owner lost / stop: readiness false
    C->>N: stop after fencing app services
    N->>W: stop HTTP + WS
    W->>P: close and release tracked sockets
    N->>N: release owned runtime resources
```

In the deferred path there is no socket during module initialization or maintenance. `server:started`/`start()` completion means graph readiness; `startWeb()` completion means listener readiness after all configured binds, final admission and actual address readback. Preserve TLS selection and redirect semantics. Concurrent bind failure/stop share one teardown, preserving the primary error and collecting cleanup failures. Admission and request authorization are different: TCP bind does not confer authorization on any command. On owner loss Router immediately denies privileged work via its existing readiness policy; stop/rollback behavior follows existing profile policy rather than inventing automatic recovery.

## 5. Choices and non-goals

**No global route suppression.** The built-in native HTTP stack remains available. Route contributors at an earlier phase are needed for raw-body processing and Router's ingress policy. Its legacy public surface is an application-level contract, not a generic XWebServer restriction. For Router specifically, mount its existing profile guard, Stage/local assets (in their exact profile-dependent order), raw webhook ahead of parsing, scoped REST and terminal 404 entirely in the early contributor. The built-in stack remains installed underneath and reachable in ordinary XNode consumers; Router's own terminal handler preserves its previously closed surface. Compare exact positive/negative routes including native default auth/MCP/upload, malformed media and HEAD/assets. For upgrades, one dispatcher per listener in D1: native OR scoped app gateway, not simultaneous independent WS handlers on different paths; Stage Host/Origin and transport gate must run inside the actual upgrade handoff. Multi-gateway dispatch is outside scope. If any conflict cannot be addressed by the existing contributor mechanism and the new pre phase, raise it for review rather than disable the native stack or broaden exposure.


| Option | Result |
|---|---|
| Existing route contributors only | Insufficient: `_routes` is applied after native parsers/Routes and native listener binds during XNode boot. |
| Extend existing native interfaces | **Proposed**. Optional deferred start, pre-contributors and before-bind upgrade registration. Preserve native defaults and existing `_routes`, no new hosting mode. |
| A separate closed-stack application mode | **Rejected in Tamir review.** Unnecessarily duplicates or suppresses native capabilities. Use app-owned route admission and targeted ordering instead; verify no new public routes in Router. |
| Replace Express / remove dependency, or separate node-host package | Not needed for this purpose. Revisit only under a separate approved architecture/release decision. |
| Move all sidecars to primary listener | Rejected for now: weakens deliberate ingress boundaries and changes hosted contracts. |

- No default module graph change, new package, GraphQL/REST alternative framework, UI changes, XVM refactor, schema or persistence redesign.
- No migration of legacy SQLite or hosted/Gemini/PayPal business logic in this change. No change to #267 or the current local Sandbox exercise.
- Preserve configured native HTTP/TLS behavior, not a hard-coded HTTP-only application mode. First Router PoC uses its existing HTTP profile; prove default TLS unaffected and deferred TLS parity before claiming support. No extra listener for Router.
- No hard-coded numeric application ports; use configured binding. Temporary fixtures use OS-assigned port 0, not a hidden boot socket.

## 6. Delivery gates

| Gate | Deliverable | Authority |
|---|---|---|
| D0 | HLD and Detailed Design review; exact 2.2.1 base reconciliation | Design review accepted; record verified base before any code |
| D1 | XNode/XWebServer additive implementation and compatibility tests, isolated private branch | Tamir approved conditionally in #269; start only once base verification succeeds |
| D2 | Disposable PostgreSQL Router PoC with pinned exact SDK and synthetic fixtures; route and lifecycle parity | Separate scoped PoC approval |
| D3 | Full local Router integration and regression, native restore/rollback test | Separate integration approval |
| D4 | Release/package publication or Stage/Production migration | Explicit independent decision, not authorized here |

D1 only is owner-approved subject to exact base verification; D2–D4 are not authorized. A failing route, lifecycle, auth, store or settlement gate means stop and report, not relax readiness/authorization. Restoring the exact predecessor and independently restored disposable store is the safe rollback qualification; live data changes require a separate approved plan.

## 7. Decisions for Tamir / implementation owner

- Accept `_defer_web_start?: boolean` and `startWeb(options?)`, optional `_pre_routes` alongside existing `_routes`, before-bind upgrade registration. No `_web_composition` mode, no global route suppression.
- Keep native HTTP/TLS behavior, defaults and routes. First PoC exercises existing Router HTTP binding.
- Preserve Router's entire existing ordered stack in the pre contributor (including terminal 404), not a new invented allowlist; confirm parity later in D2. Retain native features for all regular consumers. One upgrade dispatcher per selected listener and actual upgrade admission, no simultaneous independent gateways.
- Agree to leave the legacy public exports, default module order/settings/HTTP behavior and existing sidecars unchanged.
- Confirm Gordy's actual 2.2.1 branch/commit before code; check overlap with #234/#242/#243 and existing package release hold.

Read [Detailed Design](xwebserver-composition-detailed-design.md) for the exact proposed signatures, failure state machine, ordering, file plan, and test matrix.
