# XNode 2.2.1 — Native XWebServer Composition (Detailed Design, revised)

> **Review Candidate — Not Approved** · 2026-12-27 · [#269](https://github.com/AimeVerse/aime-operations/issues/269) · [HLD](xwebserver-composition-hld.md)
>
> Tamir architecture review: extend the existing native interfaces. **No new application composition mode, no global suppression of native routes, no new routing framework.** This revision supersedes the original closed-stack proposal. Proposed signatures below are design only. No code/test changes. Reconcile against Gordy's verified 2.2.1 integration ref before implementation; not yet verified remotely. Docs reference [XNode d128af11e44c](https://github.com/xpell-ai/xnode/tree/d128af11e44c4d96a65d727eb59b884ef45866b9) (manifest 2.1.0) and [Router 1214c35a](https://github.com/AimeVerse/xai-router/tree/1214c35afcab7ac007e3378c3c6082595aa24c8b). No service/SDK changes.

## 1. Scope and requirements

| ID | Behavior | Verification |
|---|---|---|
| XW-01 | Unchanged default XNode boot, routes, middleware, TLS, transports, exports and module graph. | V1 |
| XW-02 | Optional deferred web start: complete runtime boot without binding HTTP/HTTPS; start only when requested. Maintenance stays listener-free. | V2 |
| XW-03 | Add early contributor registration before built-in HTTP middleware; retain the current `_routes` stage and native route stack. | V3 |
| XW-04 | Supply optional upgrade registration before native listen; XWebServer remains primary server/socket owner. Honor existing listener/TLS configuration. | V3, V4 |
| XW-05 | Preserve Router's externally reachable route set, pre-parser raw webhook, existing auth and domain operations via Router-owned route policy, not SDK route suppression. | V5 |
| XW-06 | Safe lifecycle, no duplicate bind, no residual owned resources or partial-cleanup skip. | V4 |
| XW-07 | Preserve independent ingress, financial verification/idempotency, tenant and store ownership. | V5 |
| XW-08 | Exact independently qualified SDK and isolated data; no publication, live provider or hosted service action. | V6 |

**Non-goals:** no `_web_composition` flag, no closed/empty stack mode, no mandatory removal of built-in routes, no separate Express owner or new web package, no mandatory disable-Wormholes or disable-TLS option for general apps. Router may retain its existing setting disabling the generic Wormholes gateway because it already supplies its own scoped gateway. No fixed application port or arbitrary deadline. No changes to feature #267, SDK release hold, or running #264.

## 2. Proposed API: additive changes only

The current API already supports `_routes?: XWebRouteContributor[]` with `XWebRouteContributor = (app: Express, server: XWebServer) => void`. In reviewed code, XNode registers them and adds the built-in File Service contributor before calling `load()` and `start()`; XWebServer's `load` applies contributors **after** native JSON/form/CORS/default routes/static files. See [XNode L37–54, 296–307](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L296-L307), [XWebServer L443–485](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L443-L485).

Two optional XNode fields, reusing the existing contributor type:

```ts
// Add to the existing XNodeOptions; no mode enum or new host.
_defer_web_start?: boolean;            // default false; omit to retain old boot
_pre_routes?: XWebRouteContributor[];  // default []; early phase, same signature
// _routes?: XWebRouteContributor[];   // unchanged existing phase
```

Proposed signatures and one small upgrade registration hook:

```ts
interface XWebOwnedUpgradeResource {
  close(): void | Promise<void>; // close its own WS/registration, not borrowed HTTP server
}

interface XWebUpgradeContext {
  readonly server: import("node:http").Server; // existing native selected HTTP/HTTPS handle
  own(resource: XWebOwnedUpgradeResource): void;
  isAccepting(): boolean; // native transport state; not business authorization
}

type XWebUpgradeContributor = (context: XWebUpgradeContext) => void;

interface XWebStartOptions {
  // Optional hook: an application may reassert its current business admission
  // immediately before and after bind. No new general-purpose auth requirement.
  _assert_admitted?: () => void;
  _upgrades?: readonly XWebUpgradeContributor[]; // register prior to listen
}

interface XWebListeningInfo {
  readonly _host: string | undefined; // use existing configured host semantics
  readonly _port: number;              // effective HTTP port, including :0 allocation
  readonly _https_port?: number;       // effective HTTPS port when enabled
}

class XNode {
  start(options?: XNodeOptions): Promise<void>; // existing
  startWeb(options?: XWebStartOptions): Promise<XWebListeningInfo>; // deferred boot path
  stop(): Promise<void>; // existing
}

// Additive XWebServer method overload/extension: retain useRoutes(handler).
// useRoutes(handler, phase?: "pre" | "default")
// XWebServer.start(options?: XWebStartOptions) retains its existing return behavior.
// XNode.startWeb adapts ready/listening metadata from native server handles.
```

The optional phase parameter avoids creating a second route contributor type. Internally queue pre contributors and apply once before native middleware; existing default contributors remain in their original order. `_pre_routes` works even with ordinary automatic start. `startWeb` is a convenience for a successfully started deferred XNode; no required new flags for legacy users. Existing `XWebServer.start()` direct callers must retain compatibility; a deferred XNode owns and guards its associated native start until runtime boot completes (no bypass through ordinary early start). Choose the smallest internal readiness check in the verified SDK rather than a new public state framework. As before, trusted same-process application code has access to native handles; the contract is not a sandbox against arbitrary in-process modification.

**Host/port/settings:** preserve existing settings and binding semantics, including HTTP plus HTTPS when configured. Do not restrict application host/port beyond existing validation; port 0 is legitimate for disposable testing. First Router PoC uses its existing HTTP-only settings behind current ingress. Test deferred TLS/default native transport against existing contracts; if a necessary SDK capability is unavailable, raise a design decision before advertising support. Avoid any mandatory new mode or generic route filtering.

### Existing caller: unchanged

```ts
const node = new XNode();
await node.start({
  _port: 4000,
  _routes: [existingRouteContributor],
});
// Native web server starts during boot, exactly as before.
await node.stop();
```

### App caller: earlier middleware, automatic start

```ts
await node.start({
  _pre_routes: [
    (app) => app.use(applicationMiddleware),
  ],
  _routes: [applicationRoutes],
});
// Existing native middleware/routes and normal start still run.
```

### App caller: defer bind until its own initialization finishes

```ts
await node.start({
  _port: configuredPort,
  _host: configuredHost,
  _defer_web_start: true,
  _pre_routes: [applicationPreRoutes],
  _routes: [applicationRoutes],
});
await initializeApplication();
const listening = await node.startWeb();
// Same XWebServer; no second Express or HTTP server.
```

### Router adapter sketch (illustrative, not existing executable APIs)

```ts
const node = new XNode();
let ready = false;
const isReady = () => ready && existingReadinessAndOwnerChecks();

await node.start({
  ...existingRuntimeOptions,
  _defer_web_start: true,
  _host: configuredHost,
  _port: configuredPort,
  _web_settings: {
    "enable-ssl": false,
    "enable-wormhole": false, // existing Router-specific setting
  },
  _pre_routes: [
    mountRouterIngressPolicy,
    mountExistingRawWebhookIfEnabled,
    // Add existing Router routes here only where precedence requires it.
  ],
  _routes: [mountRemainingRouterRoutes],
});
const store = await openExistingRouterStore(node);
await recoverAndLoadExistingDomainModules(store);
await existingFinalAsyncReadinessChecks(store);
subscribeExistingOwnerLoss(() => {
  ready = false;
  stopExistingArmedWork();
});

const endpoint = await node.startWeb({
  _assert_admitted: () => assertExistingCurrentAdmission(store),
  _upgrades: [attachRouterUpgradeGuardThenExistingGateway],
});
assertExistingCurrentAdmission(store);
ready = true;
```

Named functions in this sketch refer to existing ownership, route and reconciliation operations. Actual routing may need the existing REST/static handlers in the early phase to avoid native parser or asset precedence; measure exact route parity before choosing. Do not implement new abstract domain hooks. The optional admission callback must be synchronous (throw on failure; async owner/recovery verification is completed outside). Router uses it to preserve its own final gate; ordinary apps need not supply it. Owner loss is sticky for the app; do not publish ready after loss. Error path withdraws readiness and closes app-owned sidecars/managed reads and XNode, preserving primary and cleanup failures.

### UML class view

```mermaid
classDiagram
    class XNodeOptions {
        +_defer_web_start
        +_pre_routes
        +_routes
    }
    class XNode {
        +start(options)
        +startWeb(options)
        +stop()
    }
    class XWebServer {
        +useRoutes(handler, phase)
        +load()
        +start(options)
        +stop()
        -ownedServers
        -trackedSockets
    }
    class XWebStartOptions {
        +_assert_admitted()
        +_upgrades
    }
    class XWebUpgradeContext {
        +server
        +own(resource)
        +isAccepting()
    }
    class XWebOwnedUpgradeResource {
        +close()
    }
    XNode --> XNodeOptions : config
    XNode *-- XWebServer : existing ownership
    XNode --> XWebStartOptions : optional deferred bind
    XWebServer --> XWebUpgradeContext : borrowed server before bind
    XWebServer *-- XWebOwnedUpgradeResource : cleanup registration
```

Conceptual private names only; reuse existing fields and lifecycle promises.

## 3. Lifecycle and ordering

Two concerns exist already: XNode runtime graph and native XWebServer listener. Deferred start separates their timing. No new global lifecycle manager. In the deferred branch, preserve settings and setup, load modules first, then prepare/load the web stack and bind through native startWeb after the app's initialization. Existing auto-start branch maintains its current load and bind timing.

```mermaid
stateDiagram-v2
    [*] --> New
    New --> Booting: start defer=true
    Booting --> RuntimeReady: graph + checks pass
    Booting --> Failed: boot error
    RuntimeReady --> PreparingWeb: startWeb
    PreparingWeb --> Binding: routes + upgrade registration
    PreparingWeb --> Failed: setup/admission error
    Binding --> Listening: successful listen
    Binding --> Failed: failure/admission loss
    RuntimeReady --> Stopping: maintenance stop
    Booting --> Stopping: stop
    PreparingWeb --> Stopping: stop
    Binding --> Stopping: stop
    Listening --> Stopping: stop
    Failed --> Stopping: cleanup
    Stopping --> Stopped: release
    Stopped --> [*]
```

- `start` honors existing startup coalescing and exclusive Core ownership. Deferred completion marks runtime graph ready, not listener bound, so the existing `server:started` event retains its runtime meaning. Use startWeb completion and actual address for listener state. Verify subscribers; no new mandatory event.
- `startWeb` before runtime completes rejects without opening a port. In auto-start mode use existing native startup contract; no new bind. Coalesce concurrent identical deferred calls; no second listener or route re-registration. A conflicting request to change options while binding/listening fails clearly (not silently reconfigure). Keep normal default native behavior for old calls.
- Successful bind returns effective configured address/port. A precondition error before acquisition need not terminate a valid runtime; real failure after resources are acquired triggers terminal cleanup. Reuse current fresh-process requirement for stopping/restarting XNode.
- If optional admission throws before/after bind, withdraw transport gate, close acquired resources and propagate cause. Router retains existing business readiness and owner-loss checks; socket readiness does not approve any operation or payment. Maintenance/restore-only never invokes startWeb.
- Stop fences runtime/commands synchronously, withdraws transport gate, coalesces stop calls, awaits in-flight bind settlement and ensures all tracked resources released. Check stopping after awaits; no subsequent listen/receipt. Avoid waiting on one's own bind promise when cleanup follows failure. App hooks should settle; cannot cancel arbitrary user code safely. All cleanup attempted even if one close fails.
- Don't freeze or disable the existing default route API globally. New pre contributors must be configured before native middleware installation (because appending later cannot prepend to Express); reject unsupported late **pre** registration rather than pretending it is early. Existing default late contributor semantics remain unchanged. Router snapshots the selected configuration during its own start and does not mutate it during the parity exercise.

### Sequence: deferred Router primary listener

```mermaid
sequenceDiagram
    participant R as Router
    participant N as XNode
    participant S as Store
    participant W as XWebServer
    participant L as Native HTTP server
    R->>N: start(_defer_web_start=true)
    N->>N: existing runtime graph startup
    N-->>R: graph ready, no bind
    R->>S: initialize, acquire, recover and verify
    R->>R: load existing domain modules
    R->>N: startWeb(options)
    N->>W: load configured routes
    W->>W: early contributors
    W->>W: native middleware, routes, default contributors
    W->>L: create and track unbound server
    W->>L: attach native and/or app upgrades
    W->>R: optional assert admission
    W->>L: listen
    L-->>W: listening
    W->>R: optional assert admission
    W-->>R: effective address
    R->>R: publish business readiness
    Note over R,L: Existing per-request and WS policy remains authoritative
```

### Upgrade hook and resource ownership

Current native `startListeners` binds HTTP and optional HTTPS, then installs default Wormholes and fallback. For deferred path, separate creation/registration from listen: prepare server(s) using same native settings, track sockets; use the selected server (HTTPS if configured, otherwise HTTP) for the existing native and/or app upgrade registration before listen. No external listener, no new command framework. Default no-option boot and route ordering unaffected; do not change legacy path unnecessarily. Verify deferred TLS sequencing and redirect behavior in native tests.

For Router, existing scoped WH gateway replaces default WH using its already-established `enable-wormhole: false` setting. Generic apps may use native WH/defaults, and the hook can coexist with native WH for nonconflicting upgrade routes as supported by the actual SDK. Detect/confine any route collision: do not silently register two handlers for the same upgrade. No mandatory SDK disable flag. App upgrade hooks receive borrowed server and immediately register each acquired close resource; they must not bind or close the borrowed HTTP server. Reuse native socket tracker and close registered WS resources; terminate clients and detach upgrade handlers. If contributor setup throws, close resources already registered. Keep native owned WH teardown for defaults.

During bind/stop, app domain work remains gated; where needed, use native transport admission in actual upgrade handling, not an independent listener that destroys a socket while another listener still processes the upgrade. Confirm the exact Wormholes SDK supports pre-bind handoff, ordering and guard before implementation. If not, return a focused design amendment rather than build another transport or weaken existing policy. Existing request-level HELLO, auth, context and readiness semantics are preserved after bind. No generic requirement for an admission callback, no new expiry.

## 4. Route phases and Router compatibility

```mermaid
flowchart TD
    B["XWebServer creates Express app"] --> P["NEW optional pre contributors"]
    P --> J["Existing native parser and middleware"]
    J --> N["Existing native routes and assets"]
    N --> A["Existing _routes contributors"]
    A --> G["Configured native / custom transport"]
    G --> F["Existing fallback"]
```

The phases specify **registration order**, not a claim that every request passes through all phases: Express uses normal middleware matching and termination. The early phase enables app-specific guards or handlers (raw webhook, exact asset or REST route where measurement proves necessary) to end a request before a conflicting default middleware; the native route stack itself remains installed and enabled by its existing configuration. Ordinary apps see exactly the same default capabilities.

Router has historically excluded native upload/MCP/OAuth/bootstrap/default gateway from its exposed surface. We must not accidentally enable those routes during this hosting-only migration. Use Router's own ingress policy using existing handlers/allowlist. Before native stack, match the permitted method/path and profile (including static file inventory and headers), return existing 403/404 for denied requests. Do not implement a global new default-route switch. Where a native handler on an allowed path interferes with the current Router result, mount the relevant existing Router handler earlier, if supported; validate the result. Keep legitimate native endpoints that the Router explicitly chooses to expose in a separately reviewed scope; no new exposure merely because the host changed.

| Router surface | Planned registration | Invariant |
|---|---|---|
| Sandbox host/origin; Stage private Console guard | Early, before any native processing | Same guard and exact origin, no expanded auth. Stage upgraded server guard before WH attachment. |
| Router allowed method/path, profile and unknown-route behavior | Early application middleware derived from existing reachable surface; verify static GET/HEAD behavior | Prior 403/404 and no new native route exposure. Must not invent business restrictions or block valid routes. |
| PayPal first-payment webhook (if enabled) | Early, ahead of any generic parser | Preserve exact raw bytes, 16,384-byte limit, inflation off, UTF-8 validation, selected transmission headers and status mapping. |
| Console / Onboarding / assets | Existing contributor; earlier only as needed to preserve current precedence | Same files, fallback, headers, paths/methods. |
| Router Wormholes REST | Existing gateway via app contributor, earlier if native parser would change limits/errors/raw body handling | Same existing gateway and scoped authorization; default WH setting already disabled for Router. |
| Router Wormholes WS | Pre-bind hook; same actual server and gateway | Same origin/auth/path/scope/envelopes; no duplicate default upgrade. |
| Unknown allowed-but-unmatched route | App-level existing fallback semantics; verify that built-in fallback does not alter Router result | Exact baseline 404. Use targeted Router handler/middleware where needed, not a new closed native mode. |

Measure positive and negative requests against old and new host for each profile. Do not assume installed native routes are exposed if the application rejects earlier; equally, don't assume route parity simply because a middleware exists. If the proposed early phase cannot achieve parity without targeted changes, **stop for review** and justify the smallest additional native extension. We explicitly reject globally removing all native routes or adding a generic closed-stack mode in advance. The implementation plan must not silently route unmatched requests to an expanded native surface.

Source: [Router route assembly](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L170-L189), [RouterGateway](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/runtime/RouterGateway.ts#L32-L87), [raw webhook](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/modules/XAIRouter/payments/paypal-sandbox/PayPalFirstPaymentWebhook.ts#L5-L22), [#268 route parity](https://github.com/AimeVerse/aime-operations/issues/268#issuecomment-8126672867).

**Separate ingress remains unchanged:** [Sandbox webhook-only bridge](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/scripts/review-onboarding-sandbox.mjs#L130-L142) and [Stage Pulse private socket](https://github.com/AimeVerse/xai-router/blob/615e9bd52727db72e82e872e5d958bab11ada66d/server/src/runtime/StagePulseService.ts#L37-L86). Never expose UI/Console/Wormholes to the payment relay. Preserve independent payment settlement/readback, event deduplication, one grant, pending/restart and checkouts; no financial logic changes.

## 5. Minimal file-level plan (not implementation approval)

| Step | File/seam | Proposed edit | Preserve |
|---|---|---|---|
| M1 | XNode `src/XServer/XNode.ts` L37–54, 210–264, 272–379 | Extend XNodeOptions with optional `_defer_web_start`, `_pre_routes`. Validate contributors using existing validation; keep same module graph, distinguish deferred web start at existing call site. Add startWeb with state gate/receipt. | Normal start/port/settings, default module order, existing file-service contributor, Core and storage. |
| M2 | XWebServer `src/XServer/XWebServer.ts` L366–409, 443–485 | Add early phase to current route contributor registration and apply immediately after Express creation before default parser/middleware. Keep all existing middleware/route installation and default phase. | Native XAuth/OAuth/MCP/static/CORS/asset routes, File Service, legacy contributor behavior. |
| M3 | Same L492–637 | Optional pre-bind upgrade callback/ownership cleanup; on deferred start prepare and attach native/custom upgrades before bind, reuse existing start/listen/track/close logic; no duplicate server implementation. | Existing legacy startup, TLS settings, native WH behavior for old consumers. |
| M4 | `src/index.ts` L103–108 | Export only needed new option/hook types via existing barrel. | All supported exports and deep paths; no new package. |
| M5 | Existing XNode tests + focused fixture | Add V1–V4 tests incl packed consumer; run default compatibility first. | Existing test meaning and tests for default behaviors. |
| P1 | Router `server/src/candidate/PostgreSQLComposition.ts` | In separately approved PoC, replace standalone Express/HTTP with deferred native XNode/XWebServer, reuse current routes and configured origin/port, unchanged store checks. No boot :0. | Original handler/policy and all service profile semantics. |
| P2 | Router `RouterGateway.ts`, `HostedStageConsole.ts`, existing UI/webhook paths | Adapt only route/upgrade mounting order and existing Router ingress admission required for parity. Prefer existing routes in default phase where safe, raw webhook/guards in pre. | Domain authorization/Google/PayPal contracts; no generic route suppression. |
| P3 | Router app-owned lifecycle and SDK recipe/tests | Close sidecars/managed reads even if an earlier close rejects; final native stop owns HTTP/WS. Pin artifact graph and independently qualify rollback. | Running #264 and its exercise, original router_dev, unrelated branches. |

XNode existing [stop L395–447](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L395-L447) already fences Core and all-settled cleanup. XWebServer [L555–604](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L555-L604) tracks server/socket ownership; extend existing tracker for borrowed upgrade resources and avoid waiting for an open WS before terminating clients. Preserve failure error reporting and avoid closing unrelated handles. Router app-side cleanup [L329–348](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L329-L348) needs review only in changed ownership slice.

M1–M5 are XNode-only and require separate approval. P1–P3 later separate Router PoC. Legacy SQLite and package extraction excluded.

## 6. Compatibility and dependency checks

| Lane | Source | Qualification |
|---|---|---|
| Verified design base | XNode d128af11e44c, manifest 2.1.0 | Preserve existing public defaults/API; documentation only. |
| Gordy 2.2.1 | exact integration ref not verified | Reconcile current code and tests; do not edit TLS/other contributors' branch or merge without authority. |
| #257 local / Stage-derived | Router 7858da1 / XNode a7926fb9 | Verify exact workspace identity for later candidate; Stage source-only/synthetic. |
| #264 | Router 1214c35a / sealed SDK npm 2.2.0-rc.1 | New isolated compatible SDK recipe/receipt before candidate; no silent SDK swap or bypass. |
| Pulse | Existing native host/contributor pattern | Default regression only; no app edit. |

Use pinned reproducible build/lock/artifact/ABI checks and independent packed consumer. No package publication. The broader [host composition design](https://github.com/xpell-ai/xnode/blob/15171cc342e6e10525317d1cb23bbdaa3f6b2d15/docs/architecture/xnode-host-composition-design.md) is not required here.

## 7. Acceptance matrix (not executed)

Prove each requirement in isolated processes using installed native tooling and existing fixtures. No real provider credentials/calls, no live local Router/Stage/Production. Existing test failures separately attributed to exact baseline. Record actual versions, commands, test counts and source/diff.

| ID | Test and expected result |
|---|---|
| V1.1 | Old `start()`, old `_routes`, default native HTTP endpoints, static files, parser/CORS/headers, fallback, default WH, module order and stop all unchanged. No option required. |
| V1.2 | Legacy TLS and previous deep imports/exports/type declarations verified; clean packed-consumer tests. |
| V2.1 | Deferred boot and maintenance: instrument actual listen calls, zero; XNode modules/owner capability ready. No auto-start when deferred. |
| V2.2 | Default bind and intentional deferred bind through existing settings; free fixed port and OS-assigned :0 both work; actual address returned. Router PoC exactly one owned HTTP listener. Deferred native TLS settings parity verified separately. |
| V2.3 | Premature startWeb and conflicting repeat configuration reject without a socket; same-option concurrent starts do not double-register or bind. |
| V2.4 | Optional app admission hook succeeds or rejects; no hook needed for ordinary app. Invalid pre/upgrade contributor handled consistently, no socket leaks. |
| V3.1 | Pre middleware observes original body/order, can terminate an app request before native parser. Existing native routes remain reachable in an unrestricted native fixture and existing _routes run in their original order. With no pre contributors, behavior unchanged. |
| V3.2 | Pre + native + original app route precedence, raw request bytes including whitespace, media type and malformed/oversized/compressed behavior; test supported late default contributor behavior and rejection of late pre registration. |
| V3.3 | Native WH remains available when configured, custom selected upgrade attaches before bind and both REST/WS policy/context match native contracts. Nonconflicting route registration or supported precedence; no double dispatch on conflict. |
| V4.1 | Pre/upgrade hook throws (including after owned resource registration), optional admission fails: no success receipt/socket leak; prior resources closed and cause retained. |
| V4.2 | Port collision and post-bind admission failure: close owned listener(s)/WS only; unrelated existing service remains. |
| V4.3 | Stop during boot/bind, duplicate calls, stop twice, restart only as supported existing fresh process; no deadlock. |
| V4.4 | Open HTTP and WS at stop; one close rejects, all owned resources' cleanup attempted and aggregate reported. Native/default shutdown regression. |
| V4.5 | Race during bind/stop; actual upgrade and per-request policy prohibits unauthorized domain work before readiness. Existing HELLO/login semantics after bind. |
| V5.1 | Disposable Router positive/negative route matrix for local/Sandbox and synthetic Stage: exact reachable surface, no accidental native admin/auth/MCP/upload/default gateway/asset exposure, unchanged static/404/raw parser/WH. Default XNode routes remain installed; Router guard/precedence preserves public profile. |
| V5.2 | Isolated PostgreSQL synthetic account/project, password/auth, tenant/project/API key, scoped XVM, owner-loss and restart identity, existing managed read and maintenance semantics. |
| V5.3 | Offline synthetic signed webhook, independent readback mismatch, duplicate/raw-header variants, malformed or compressed/oversized body, same status mapping; one approved synthetic 60,000 grant, no replay grant, pending/recovery/restart. |
| V5.4 | Relay only allowed webhook/health; deny public UI and WH. Synthetic Stage Pulse Unix ingress maintains existing method/key/context/upgrade boundary. No provider egress. |
| V6.1 | Clean exact XNode build/test, package declaration consumer, locked dependency and ABI verification, existing release hold. |
| V6.2 | Stop candidate and verify socket/writer fences released; restart exact predecessor source/SDK/profile on independently restored disposable compatible store, same auth/account/project/journal. Never overwrite live store. |

Later commands use actual scripts after verified 2.2.1 checkout, including existing main manifest `npm run build`, `npm test`, packed consumer check, guarded disposable PostgreSQL tests. No tests/builds executed to author the docs.

## 8. Decisions, risk and review gates

- This revision resolves the prior design choice: **extend, do not isolate or replace the native web stack.** Confirm the specific minimal API names and pre-phase semantics against Gordy's source before code.
- Highest risk: native route collision or native parser changes the Router result. Measure actual parity including all negative paths; scope with Router ingress middleware and targeted precedence. If not sufficient, bring evidence to design review. Do not pre-emptively add a generic disable-all switch or broaden the product surface.
- Confirm native upgrade hook capability and TLS listener selection in exact SDK; if new transport abstraction seems required, stop and revise the design before coding.
- Optional assertion is a generic lifecycle hook, not a required financial activation mechanism or additional approval loop.
- Concurrent #234/#242/#243 changes and release hold unaffected. Verify 2.2.1 lineage; do not assume historical package matches #264 sealed graph.
- Separate approvals: D0 design review → D1 XNode focused implementation → D2 disposable Router PoC → D3 local integration → D4 any live deploy/publication. No changes to #267, #264 live exercise, main or hosted environments now.

## References

[HLD](xwebserver-composition-hld.md) · [#269](https://github.com/AimeVerse/aime-operations/issues/269) · [#268](https://github.com/AimeVerse/aime-operations/issues/268#issuecomment-8126672867) · [Native XNode startup/options](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L272-L379) · [Native middleware order](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L443-L485) · [Native bind and cleanup](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L492-L637).
