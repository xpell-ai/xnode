# XNode 2.2.1 — Native XWebServer Composition (Detailed Design)

> **Review Candidate — Not Approved** · 2026-12-27 · [#269](https://github.com/AimeVerse/aime-operations/issues/269) · [HLD](xwebserver-composition-hld.md)
>
> Design only. The signatures and error identifiers below are proposals; no production code or tests were changed. The final implementation must reconcile this design with Gordy's verified 2.2.1 integration source. The current remote documentation base is XNode [d128af11e44c](https://github.com/xpell-ai/xnode/tree/d128af11e44c4d96a65d727eb59b884ef45866b9), package 2.1.0, and the Router baseline is [1214c35a](https://github.com/AimeVerse/xai-router/tree/1214c35afcab7ac007e3378c3c6082595aa24c8b). No exact existing 2.2.1 integration ref was confirmed.

## 1. Requirements and design trace

| ID | Required behavior | Verification group |
|---|---|---|
| XW-01 | Default XNode behavior/API and module/route order unchanged. | V1 |
| XW-02 | Application composition boots modules with no HTTP/HTTPS bind, including no ephemeral :0 bind; maintenance remains listener-free. | V2 |
| XW-03 | Exactly one explicitly configured native HTTP listener, after app admission; concurrent starts cannot duplicate it. No numeric port policy. | V2, V4 |
| XW-04 | Explicit, ordered route stack only; no inherited parsers, default routes/transport/fallback or implicit CORS. | V3 |
| XW-05 | REST and upgrade contributors use same owned server and preserve existing Router policies. | V3, V5 |
| XW-06 | Abort/failure/stop release tracked HTTP/WS resources and owned runtime; no partial cleanup skip or in-process restart. | V4 |
| XW-07 | Preserve provider event raw bytes, identity, financial settlement and idempotency; unchanged independent ingress. | V5 |
| XW-08 | Pinned exact SDK and isolated store; no Stage/Production/publish or live payment. | V6 |
| XW-09 | Explicit mode rejects unsupported/ambiguous options; no implicit bind. Runtime module readiness is independent of app admission. | V1, V2, V4 |

## 2. Selected API proposal

Use one coherent opt-in rather than exposing unrelated switches. Either existing default/legacy mode or **application** mode. Application mode implies deferred bind, fresh explicit stack and one HTTP listener. No new package or second host.

### Public contract (TypeScript sketch; not implementation)

```ts
// Existing XNodeOptions remains unchanged except this optional addition.
type XNodeWebComposition = "application";
type XNodeOptions = ExistingXNodeOptions & {
  _web_composition?: XNodeWebComposition;
};
// Existing _routes?: XWebRouteContributor[] is reused.
// Existing _host and _port are reused. Explicit mode requires both.
// XWebRouteContributor = (app: Express, server: XWebServer) => void;

interface XWebOwnedUpgradeResource {
  // close may release its own WS clients and registration only, never the HTTP server.
  close(): void | Promise<void>;
}

interface XWebUpgradeContext {
  /** Borrowed handle, owned and bound solely by XWebServer. */
  readonly server: import("node:http").Server;
  /** Immediately register an acquired resource for guaranteed teardown. */
  own(resource: XWebOwnedUpgradeResource): void;
  /** Whether the native bind has completed and the host admits transport entry. */
  isAccepting(): boolean;
}

type XWebUpgradeContributor = (context: XWebUpgradeContext) => void;

interface XWebStartOptions {
  /** Synchronous, fail-closed assertion of the app's final admission.
      Async verification is completed by the app before invoking startWeb.
      Checked immediately before bind and after successful listen. */
  _assert_admitted: () => void;
  /** Ordered, synchronous registration; no binding or external I/O. */
  _upgrades?: readonly XWebUpgradeContributor[];
}

interface XWebListeningInfo {
  readonly _host: string;  // configured host
  readonly _port: number;  // actual listening port (nonzero, including :0 allocation)
}

class XNode {
  start(options?: XNodeOptions): Promise<void>;
  /** Application mode only. Runtime must have completed boot. */
  startWeb(options: XWebStartOptions): Promise<XWebListeningInfo>;
  stop(): Promise<void>;
}
```

`ExistingXNodeOptions` is explanatory shorthand, not a proposed renamed/exported type. Update the existing type in place; export new types via the existing barrel. Existing XWebServer `start()` remains available for legacy users; it **must reject** in application mode so it cannot bypass XNode's runtime gate. The native internal application bind entry is called only through XNode after runtime boot; choose a package-internal entry point/capability rather than exposing a second public bypass. Underlying `_web_server`/ `_express_app` are already reachable to trusted in-process code; this is an API/ownership contract, **not** a sandbox against arbitrary malicious code running in the same process.

Proposed mode validation:

- No option or undefined: old path exactly; legacy `_routes`, HTTP/TLS, default Wormholes, defaults and ordering preserved.
- Explicit application mode: require host and integer port 0–65535; port 0 is allowed as an OS-assigned test binding. Production profile validation stays in Router. Reject unsupported TLS in this first slice (effective enable-ssl must be false). Require effective enable-wormhole false: no implicit default gateway. Reject invalid or unknown composition modes, ambiguous combinations, conflicting direct settings, invalid contributors or late registration before any socket creation. Validate effective settings after resolution, not only input.
- Existing `_routes` list is snapshotted and validated at start. In app mode, apply once during explicit stack preparation at `startWeb`, after domain startup. No built-in file-service route injection; module initialization itself is unchanged. Disallow supported `useRoutes` registration after explicit snapshot/boot to prevent route drift (before boot, existing pre-registered contributors may be captured in documented order; reject duplicate registration attempts when detectable; never silently append defaults). Application code must not mutate the borrowed Express app after configuration. Do not attempt to tamper with private Express internals to enforce a false security boundary.
- No automatically added middleware/route/asset fallback. An empty explicit stack is valid and exposes no app endpoint (plain Express unmatched 404); Router supplies its current terminal 404. No automatic native JSON parser, OAuth admission controller, TLS redirect, default Wormholes, package transfer, bootstrap, XAuth/MCP/File Service, CORS or static routes. Existing default stack untouched.

### Example: legacy unchanged

```ts
const node = new XNode();
await node.start({
  _port: 4000,
  _routes: [existingRouteContributor]
});
await node.stop();
```

### Example: Router composition (illustrative, not executable replacement)

```ts
const node = new XNode();
let ready = false;
const isReady = () => ready && existingReadinessAndOwnerChecks();

await node.start({
  ...existingRuntimeOptions,
  _web_composition: "application",
  _host: configuredHost,
  _port: configuredPort,
  _web_settings: { "enable-ssl": false, "enable-wormhole": false },
  _routes: [mountExactExistingRouterStack]
});
// No port opened. Store owner acquisition requires started XNode.
const store = await openExistingRouterStore(node);
await recoverAndLoadExistingDomainModules(store);
await existingFinalAsyncReadinessChecks(store);

// Register owner loss before startWeb; if lost in flight, do not publish readiness.
subscribeExistingOwnerLoss(() => { ready = false; stopExistingArmedWork(); });
const endpoint = await node.startWeb({
  _assert_admitted: () => assertExistingCurrentAdmission(store),
  _upgrades: [attachRouterUpgradeGuardThenExistingGateway]
});
// The app domain gate is checked separately from generic transport gate.
assertExistingCurrentAdmission(store);
ready = true;
// Return endpoint._port in the same profile receipt.
```

The functions in this sketch deliberately refer to owning, existing Router operations, not new generic SDK APIs. The concrete Router adapter must preserve the current async owner/managed checks and bind receipt behavior. On any error—including post-bind app admission failure—withdraw readiness, close sidecars and managed reads, await node.stop, then propagate primary and cleanup failures. Owner-lost state is sticky for the process/profile; setting ready true after a lost owner is forbidden. Initialization/maintenance/restore-only skip startWeb entirely.

### UML class/detail view of the new seam

```mermaid
classDiagram
    class XNodeOptions {
        +_web_composition
        +_host
        +_port
        +_routes
    }
    class XNode {
        -_startup
        -_shutdown
        -_webBind
        +start(options)
        +startWeb(options)
        +stop()
    }
    class XWebStartOptions {
        +_assert_admitted()
        +_upgrades
    }
    class XWebServer {
        -ownedServers
        -ownedUpgradeResources
        -trackedSockets
        -accepting
        +load()
        +start()
        +stop()
    }
    class XWebUpgradeContext {
        <<interface>>
        +server
        +own(resource)
        +isAccepting()
    }
    class XWebOwnedUpgradeResource {
        <<interface>>
        +close()
    }
    XNode --> XNodeOptions : boot
    XNode --> XWebStartOptions : deferred bind
    XNode *-- XWebServer : exclusive owner
    XWebServer --> XWebUpgradeContext : lend before bind
    XWebServer *-- XWebOwnedUpgradeResource : cleanup registry
    XWebUpgradeContext --> XWebOwnedUpgradeResource : register immediately
```

Names of private fields in diagrams are conceptual; reuse existing ones instead of duplicating state.

## 3. Lifecycle, concurrency and failures

There are two lifecycles (existing XNode runtime and opt-in XWebServer transport). Avoid a duplicate global state machine: extend existing runtime ownership checks and track only the additional web-bind transition.

```mermaid
stateDiagram-v2
    [*] --> New
    New --> Booting: start application mode
    Booting --> RuntimeReady: graph + readiness checks pass
    Booting --> Failed: boot error
    RuntimeReady --> Preparing: startWeb
    Preparing --> Binding: route stack sealed / upgrade setup / admit
    Preparing --> Failed: invalid setup or admission
    Binding --> Listening: listen and last admission pass
    Binding --> Failed: listen error or admission loss
    New --> Stopping: stop
    Booting --> Stopping: stop / fence immediately
    RuntimeReady --> Stopping: stop / maintenance done
    Preparing --> Stopping: concurrent stop
    Binding --> Stopping: concurrent stop
    Listening --> Stopping: stop
    Listening --> Listening: owner lost / app gate false
    Failed --> Stopping: release all acquired resources
    Stopping --> Stopped: cleanup attempted / errors reported
    Stopped --> [*]
```

| Event | Rules and result |
|---|---|
| start while boot in flight | Existing XNode coalescing/ownership. App-mode runtime can complete without listening; `server:started` still means runtime graph started, not HTTP bound. No change to legacy event semantics; use explicit startWeb Promise/address as listener receipt. |
| startWeb before start settled / wrong mode | Reject without acquiring resources; no implicit runtime boot. Proposed errors `E_XNODE_WEB_NOT_READY`, `E_XNODE_WEB_MODE`. Rejected preconditions do not terminate an otherwise valid runtime. |
| startWeb valid, first call | Freeze options and create one in-flight promise before registration/listen. Snapshot admitted callbacks; build explicit Express stack once; register upgrade resources; final pre-bind check; call native listen; final post-listen check; publish effective address only on success. |
| concurrent or repeated startWeb | Same options object/first in-flight promise may be coalesced; second different configuration rejected (`E_XWEB_CONFIGURATION_LOCKED`). After success, same options can return original receipt; no re-registration. Avoid comparing closure source text or shallowly treating different functions as equivalent. |
| failure during route/upgrade setup, listen or final admission | Gate false immediately. Close all acquired handles (including partially acquired ones registered before failure), aggregate cleanup errors with original cause. Terminally stop this runtime/process; no hidden retry/rebind. New process for a fresh attempt. |
| stop during boot/preparing/bind | Set terminal and fence Core synchronously as today, withdraw transport gate, revoke borrowed registration context, close acquired resources. Allow existing user hooks to settle; no unsafe cancellation of arbitrary application code. Check stopping after each await; no later listen/ready publish. Ensure no deadlock: startWeb failure may request node cleanup only after its own bind promise settles; stop awaits bind settlement before final cleanup, never awaits itself. |
| owner loss after listening | Existing app readiness predicate denies product commands and webhook work; armed services stop as baseline. Transport remains bound until existing profile policy stops it. Do not equate generic transport listening with business readiness, nor auto-rebind with a new store owner. |
| stop twice / restart | Identical stop promise; terminal runtime, fresh process only. Close all resources even if an early close fails. Preserve the existing fence-before-cleanup contract. |

Proposed `E_XWEB_APP_CONFIG`, `E_XWEB_CONFIGURATION_LOCKED`, `E_XWEB_APP_ADMISSION` error categories to review against existing conventions. Preserve useful cause/aggregate errors; never return a success receipt after rejected admission.

### Upgrade and bind ordering

The current native `startListeners` binds before installing optional default Wormholes and fallback. Explicit mode does **not** use that ordering. First create tracked HTTP server without listening; attach exact Stage upgrade guards and existing WS gateway (in that order); register every acquired resource immediately; then call listen. Use the existing server socket tracker to cover upgraded sockets. Host never invokes a generic default upgrade or app-supplied command dispatch on its own.

```mermaid
sequenceDiagram
    participant N as XNode.startWeb
    participant W as XWebServer
    participant A as Route contributors
    participant U as Upgrade contributors
    participant H as Owned HTTP server
    N->>W: verified runtime + start options
    W->>A: build ordered stack once
    A-->>W: completed (no defaults)
    W->>H: create and track server, unbound
    W->>U: borrowed handle + own + isAccepting
    U->>H: attach guards then WS transport
    U->>W: register each acquired close resource
    W->>N: assertAdmission
    W->>H: listen(host, port)
    H-->>W: listening / actual address
    W->>N: assertAdmission again
    W-->>N: listening receipt
    Note over W,H: On any failure, revoke admission and teardown
```

During binding or stopping, the transport gate does not permit any domain work. HTTP uses the existing stopping/pre-bind guard pattern; upgrade admission must be enforced in the actual WS upgrade path, not just by registering an independent EventEmitter listener that destroys a socket while another handler still processes it. Confirm supported Wormholes hook or explicit upgrade routing in the exact SDK; if the existing WS transport cannot enforce this ordering without change, **stop and revise design** rather than introduce a second dispatcher or weaken policy. No business readiness is implied by successful socket connection. After bind, preserve observed HELLO/REST/WS and existing request-level readiness semantics; do not turn every health/login/read into a privileged operation or broadly loosen any gate. Probe the brief bind race in V4/V5. App-specific upgrade contributors are responsible for using `isAccepting` in the supported upgrade admission route and must not call listen/close on the underlying HTTP server.

## 4. HTTP composition and parity

Match the pre-existing stack exactly rather than mechanically installing all default native routes. Existing Router entry points: [PostgreSQLComposition route assembly](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L170-L189), [RouterGateway.ts](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/runtime/RouterGateway.ts#L32-L87), [#268 route matrix](https://github.com/AimeVerse/aime-operations/issues/268#issuecomment-8126672867).

| Order | Router stack (profile-conditional) | Contract |
|---|---|---|
| 1 | Sandbox exact host/origin guard; or Stage private Console HTTP guard | Reject mismatch before downstream work. Stage upgrade guard attached to actual server before WS. |
| 2 | Stage Console asset/policy mount when eligible (Stage replica only) | Maintain exact headers, paths and auth policy. |
| 3 | First-payment webhook when explicitly enabled | Exact existing route; raw request handling before generic parser. |
| 4 | Local Application UI when local | Existing static Console/Onboarding and admin fallback only. |
| 5 | Existing `createWormholesRestRouter(options)` | Same request size/transport context/correlation/origin and allowlist. |
| 6 | Router terminal 404 | No inherited native fallback. |

Stage, local and Sandbox mounts are conditional, not a single permissive combined profile. The generic XNode default app retains default parsers, CORS, native routes and its existing fallback. In explicit mode, do not invoke default route-installation methods, the default file-service contributor, native bootstrap/static middleware, OAuth/MCP admission routes or fallback. Do not export a new request dispatch mechanism; use Express contributors and existing Wormholes with scope already defined by the owning Router.

**Financial route:** [PayPalFirstPaymentWebhook.ts](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/modules/XAIRouter/payments/paypal-sandbox/PayPalFirstPaymentWebhook.ts#L5-L22) establishes a raw JSON parser limited to 16,384 bytes, inflation off, and UTF-8 round-trip validation. Preserve exact method/path, media type, raw bytes/selected headers and status mapping; do not parse/re-serialize or infer settlement from browser redirect. Keep [native settlement and grant boundary](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/modules/XAIRouter/payments/paypal-sandbox/PayPalFirstPayment.ts#L444-L475) unchanged. Exact original #241/#264 synthetic tests must remain green; independent provider readback and duplicate/claim policy are domain invariants, not generic transport duties.

**Ingress:** keep [Sandbox webhook bridge](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/scripts/review-onboarding-sandbox.mjs#L130-L142) on separate authorized ingress; no UI/Wormholes exposure. Keep [Stage Pulse socket](https://github.com/AimeVerse/xai-router/blob/615e9bd52727db72e82e872e5d958bab11ada66d/server/src/runtime/StagePulseService.ts#L37-L86) private and unchanged. No new public webhook URL, provider calls or live ingress in any PoC.

## 5. Source-level change plan (separate approval)

| Step | File / seam | Intended change | Explicit non-change |
|---|---|---|---|
| M1 | XNode `src/XServer/XNode.ts` L37–54, 210–264, 272–379 | Add opt-in enum, validate options; capture existing contributors once; skip web load/start and automatic upload contribution only in app mode while preserving module graph; add startWeb gate and state receipt; integrate bound promise into terminal cleanup. | Legacy `start()`, scheduler, XDB/EntityManager, module order and store authority. |
| M2 | XNode `src/XServer/XWebServer.ts` L366–409, 443–485 | Extract/reuse common settings/app initialization; explicit stack calls contributors only, no default parsers/routes/fallback; validate immutable-by-contract registration phase. | Default load and OAuth/MCP behavior. |
| M3 | Same L492–637 | Reuse native server creation/listen/socket tracker; explicit HTTP path attaches contributors before listen; guard transport, manage registered upgrade cleanup and aggregated errors. Reuse native owned server rather than duplicate server code where possible. | Legacy SSL, default Wormholes and settings semantics. |
| M4 | XNode `src/index.ts` L103–108 | Export proposed type contracts only as needed; no new package. | Existing exports/deep paths. |
| M5 | XNode `src/test.ts` and focused test file(s) selected after current suite inspection | Add V1–V4 regression/isolated transport fixtures; check packed consumer declaration compatibility, not only workspace. | No provider or financial policy test rewrite. |
| P1 | Router `server/src/candidate/PostgreSQLComposition.ts` | Replace standalone `express()` and `createServer()` ownership seam with new opt-in; retain ordered route contributors, final store admission, readiness and port receipt. Maintenance path never binds. | Store schema, account/project IDs, provider logic. |
| P2 | Router `server/src/runtime/HostedStageConsole.ts`, `RouterGateway.ts`, local UI/webhook mount | Only if needed, separate route installation and upgrade registration for native attach; reuse current auth/options and scope. | Domain rules, Google auth, existing routes. |
| P3 | Router lifecycle/sidecar teardown, tests and isolated SDK recipe | Close each app-owned resource and node stop even if predecessor close rejects; qualify exact SDK/lock for profile, not silent replacement; preserve rollback predecessor. | Running #264, unrelated upgrades or release activation. |

M1–M5 are XNode-only. P1–P3 are a later, separately approved PoC in a separate branch/workspace. Existing XNode default cleanup at [L395–447](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L395-L447) already fences Core and uses all-settled for resources. Preserve it. Existing XWebServer [L555–604](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L555-L604) tracks owned servers and all sockets, including upgraded connections. Extend rather than reimplement; registered WS close must terminate clients, detach its upgrade registration and not close the borrowed server. On stop initiate all close operations then await together to avoid waiting for a WS handshake before terminating clients. Report aggregate failures; verify no unowned handle is closed. Router custom cleanup [L329–348](https://github.com/AimeVerse/xai-router/blob/1214c35afcab7ac007e3378c3c6082595aa24c8b/server/src/candidate/PostgreSQLComposition.ts#L329-L348) sequences awaits; improvement belongs only to the changed ownership slice.

## 6. Compatibility and dependencies

| Lane | Evidence | Plan |
|---|---|---|
| XNode main reviewed | d128af11e44c / 2.1.0 | Reference only. Preserve legacy APIs and package consumers. |
| Gordy 2.2.1 | Exact integrating SHA not confirmed | Verify branch/tree, compare this design to actual code and parallel work, obtain review decision if divergence. No guessed version/branch, no edit to TLS candidate. |
| #257 local/Stage-derived | Router 7858da1 / XNode a7926fb9 | A future candidate requires exact separately qualified workspace identity. Existing store not used in PoC. |
| #264 local Sandbox | Router 1214c35a / sealed npm 2.2.0-rc.1 | Require new exact isolated SDK graph and explicit compatibility/receipt review, do not bypass RC admission. |
| Pulse precedent | Existing native route contributor pattern; distinct SDK | Default regression only. No app migration or SDK replacement in #269. |

Use clean pinned builds, native ABI checks, manifests/lock/tarball checks and an independent packed consumer; no registry publication. Existing release hold and parallel 2.2.1 PG work stay untouched. The broad host-package design is not a dependency of this change.

## 7. Acceptance matrix (not executed)

All tests offline, isolated, pinned sources and fresh processes. Record exact commands, fixture, expected/actual, commit/tree and counts. No real provider secrets/calls, no running local Router, no hosted environment.

| ID | Scenario and oracle |
|---|---|
| V1.1 | Default `start()` + caller contributors: same module order, settings, native default routes, middleware behavior, transport and fallback, start/stop tests all pass. |
| V1.2 | Default SSL and default Wormholes existing tests pass; no change to legacy public/deep imports, declarations or export names. Clean packed-consumer type regression. |
| V2.1 | App mode start with instrumented listener count: no HTTP or HTTPS listen calls anywhere during boot and maintenance, no transient port 0 bind, runtime services ready. |
| V2.2 | Valid configured host/port and :0 fixture: exactly one owned HTTP bind, returned effective port or precondition error; two calls cannot create two listeners. |
| V2.3 | Invalid mode, missing host/port, out-of-range port, native TLS/default WH enabled, non-function contributor, direct legacy web start in explicit mode, premature startWeb: reject without a socket. |
| V2.4 | Late route registration or changed second-start options rejected; contributors run exactly once in registration order. |
| V3.1 | Synthetic explicit HTTP route set/methods/headers/404 matches expected; negative probes for native default endpoints, CORS, public assets, package transfer, OAuth/MCP/File Service; no leaked default fallback. |
| V3.2 | Route-specific raw parser receives original bytes (including whitespace), valid limits, correct media type, no implicit parser. Malformed, oversized, compressed and incompatible input rejected as baseline. |
| V3.3 | Only selected WS upgrade route and existing guard context; invalid path/host/origin/unsupported/auth attempts denied. REST/WS same options/scope, context, request size and envelope ID. |
| V4.1 | Start fail pre-bind admission, route contributor throw, upgrade contributor throw after registering resource: no bound port, all owned resources cleaned; original error retained. |
| V4.2 | Port collision and after-bind admission failure: no success receipt, no residual listener/server/socket/WS/DB ownership. Unrelated pre-existing listener remains up. |
| V4.3 | Concurrent startWeb same options coalesced; different options rejected; stop during boot/bind, stop twice, stop after failure, no in-process restart; detect deadlock with bounded test timeout (not production cutoff). |
| V4.4 | Stop with active HTTP and upgraded WS, one close callback rejects: every owned resource release attempted; error aggregate, no owned server left. Inject/verify partial failures, including resource registry. |
| V4.5 | Race requests/upgrades during asynchronous bind/owner admission: no unauthorized domain execution before readiness. Test actual upgrade gate, not merely absence of a successful client callback. |
| V5.1 | Disposable Router profile parity baseline vs candidate: exact positive and negative route matrix per local/Sandbox/Stage synthetic profile; Console auth and XVM scoped reads/HELLO; no new route or expanded auth. |
| V5.2 | Fresh isolated PostgreSQL synthetic account/project, valid and invalid identity, tenant access, project/admin ownership, password regression, restart with same IDs; owner-loss/readiness withdrawal. |
| V5.3 | Synthetic signed provider events with original bytes, duplicate raw-header cases, bad signatures, independent readback mismatch, malformed/oversized/compressed input; same prior status mapping. Single approved synthetic 60,000-grant path, replay and conflicting duplicate no extra grant. Durable pending/recovery/restart. |
| V5.4 | Webhook relay remains path-only, deny public UI/Console/Wormholes; synthetic private Pulse socket retains assigned-key scope, method, context and upgrade denial. No external payment egress. |
| V6.1 | Clean XNode build/test and packed consumer; exact branch/artifact/dependency/ABI verification for isolated Router; preserve prior release receipts. |
| V6.2 | Stop candidate, release listener/WS/DB fences, restore independent predecessor-compatible fixture from approved native backup; exact predecessor launcher/SDK serves same identity/project and journal. No live data overwritten or unresolved payment replay. |

Later commands should be derived from actual verified 2.2.1 scripts, e.g. existing `npm run build`, `npm test` and `npm run test:packed-consumer-types` in the reviewed main manifest; run focused native PG tests only against guarded disposable configuration. Record exact baseline passing/failing tests; do not hide pre-existing failures. No tests or builds were executed to author this design.

## 8. Implementation review / risks / stop conditions

| Risk | Gate |
|---|---|
| Hidden native middleware/default routes or generic WH bypass | Fail V3; compare actual reachable surface, not private Express stack inspection alone. |
| SDK cannot support pre-bind upgrade admission and ordering | Validate implementation contract before coding; if unsupported, ask for a narrow design amendment, not another independent HTTP server/transport. |
| Early readiness event misinterpreted | Runtime and listener receipts explicitly separate; verify all affected subscribers. |
| Unfinished close or owner loss while binding | Terminal path plus all-owned cleanup, no auto-rebind; V4. |
| Exact 2.2.1 branch differs or conflicts with parallel PG work | Reconcile source/diff with Gordy, do not rebase/overwrite without authorization; report decisions. |
| RC graph cannot use intended XNode artifact | Separate custody/compatibility qualification; do not loosen admission guards. |
| Route/status/financial differences | Preserve handlers and revert before adoption; no use of #264 exercise. |

**Review questions:** confirm combined app profile, proposed API names and single explicit HTTP-only scope; confirm route snapshot policy, upgrade close contract and actual transport support; confirm runtime versus listener semantics and failure terminality; verify actual 2.2.1 baseline and choose release dependency strategy later. XNode implementation, Router migration, package publish, Stage/Production and live Sandbox purchase remain separately gated.

## 9. References

- [HLD](xwebserver-composition-hld.md), [#269](https://github.com/AimeVerse/aime-operations/issues/269), [#268 handoff](https://github.com/AimeVerse/aime-operations/issues/268#issuecomment-8126672867).
- [XNode existing options and startup](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L37-L54), [full boot](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XNode.ts#L272-L379).
- [XWebServer parser / registration](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L443-L485), [bind, teardown and default WH](https://github.com/xpell-ai/xnode/blob/d128af11e44c4d96a65d727eb59b884ef45866b9/src/XServer/XWebServer.ts#L492-L637).
- [Broader historical host composition](https://github.com/xpell-ai/xnode/blob/15171cc342e6e10525317d1cb23bbdaa3f6b2d15/docs/architecture/xnode-host-composition-design.md) (separate proposal).
