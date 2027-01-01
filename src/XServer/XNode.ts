
import path from "path";
import fs from "fs";
import { _x, _xlog, type XFrameScheduler, type XModule } from "@xpell/core";
import { _xs } from "@xpell/node-core";
import { _xu } from "@xpell/node-core";
import { XWebServer } from "./XWebServer.js";
import type { XWebListeningInfo, XWebRouteContributor, XWebSettings, XWebStartOptions } from "./XWebServer.js";
import { PingModule } from "../modules/PingModule.js";
import { ServerXVMModule } from "../XVM/ServerXVMModule.js";
import { setXEventManager, } from "@xpell/core";
import { _xem, XEventManager } from "@xpell/node-core";
import { XAI } from "../XAI/XAI.js";
import FlowManagerModule from "../XFM/FlowManagerModule.js";
import type { EntityProviderRegistry } from "../XEntityManager/EntityProviderRegistry.js";
import { XEntityManager } from "../XEntityManager/XEntityManager.js";
import { createPostgreSQLRuntime, type PostgreSQLRuntimeOptions } from "../XEntityManager/PostgreSQLRuntime.js";
import type { PostgreSQLOwnerOptions } from "../XEntityManager/PostgreSQLOwnership.js";
import {
    XDB, XDBStorageFS, XDBStorageSqlite, type IXDBStorage
} from "../XDB/index.js";
import { XAuthModule } from "../XAuth/index.js";
import {
    MCPModule,
    markXpellMCPRuntimeFailed,
    markXpellMCPRuntimeReady,
    markXpellMCPRuntimeStarting,
} from "@xpell/mcp";

import type { IXDBEmbeddingProvider, IXDBVectorQueryProvider, XDBOptions } from "../XDB/index.js";
import { XModuleCreatorModule } from "../XGenerative/index.js";
import { XMutatorModule } from "../XMutator/XMutatorModule.js";
import { XStudioModule } from "../XStudio/index.js";
import { WormholesModule } from "../Wormholes/wh.index.js";
import { XPlanningModule } from "../XPlanning/index.js";
import { createFileServiceModule, mountFileServiceUploadRoutes } from "@xpell/file-service/server";

export type XNodeOptions = {
    _settings_path?: string;
    _work_folder?: string;
    _web_settings?: Partial<XWebSettings>;
    _system_xapps_path?: string;
    _port?: number;
    /** Listener address; public URL/domain stays in _web_settings.domain. */
    _host?: string;
    /** Override the server frame scheduler. Defaults to a paced 1 FPS scheduler. */
    _schedule_frame?: XFrameScheduler;
    _xdb?: XDBOptions;
    /** Server-owned EntityManager SQLite policy, separate from XDB storage. */
    _entity_sqlite?: { _require_full_durability?: boolean };
    /** Native trusted PostgreSQL placement, separate from XDB whole-entity storage. */
    _entity_provider_registry?: EntityProviderRegistry;
    _entity_postgresql?: PostgreSQLRuntimeOptions;
    _modules?: XModule[];
    _routes?: XWebRouteContributor[];
    _pre_routes?: XWebRouteContributor[];
    _defer_web_start?: boolean;
};

class XNodeStartupError extends Error {
    _ok = false;
    _code: string;
    _details: Record<string, unknown>;

    constructor(
        code: string,
        message: string,
        details: Record<string, unknown> = {}
    ) {
        super(message);
        this.name = "XNodeStartupError";
        this._code = code;
        this._details = details;
    }

    toXData() {
        return {
            _ok: false,
            _error: {
                _code: this._code,
                _message: this.message,
                _details: this._details
            }
        };
    }
}

/**
 * Lightweight Xpell Node server bootstrapper.
 * Host applications can simply call XNode.start() to spin up an Express HTTP server
 * using server-settings.json defaults (port/host) or explicit options.
 */
export class XNode {

    _web_server: XWebServer = new XWebServer(() => {
        if (this._defer_web_start && !this._starting_web) {
            throw new XNodeStartupError("E_XNODE_WEB_DEFERRED", "Call XNode.startWeb() on the ready runtime.");
        }
    });
    _work_folder!: string;
    _started: boolean = false;
    _settings_events_bound: boolean = false;
    private static _runtime_owner?: XNode;
    private readonly _core_owner = {};
    private _owns_core = false;
    private _owns_settings = false;
    private _bootstrap_started = false;
    private _stopping = false;
    private _terminal = false;
    private _startup?: Promise<void>;
    private _defer_web_start = false;
    private _starting_web = false;
    private _web_start?: { options: XWebStartOptions; pending: Promise<XWebListeningInfo> };
    private _shutdown?: Promise<void>;
    private _cleanup?: Promise<void>;
    private _xdb_storage?: IXDBStorage;
    private _entity_manager?: XEntityManager;

    constructor() {
    }

    // this method runs only once during first server start
    // the method call all server onSetup methods
    private ensureSetup(work_folder: string) {
        this._work_folder = work_folder;
        const server_folders = [work_folder, path.join(work_folder, "xdb")];
        const initFilePath = path.join(work_folder, ".xpell-initialized");
        if (!fs.existsSync(initFilePath)) {
            _xlog.log("⚙️ Running Xpell Server for first time , performing initial setup");
            _xu.checkFolders(server_folders);
            _xs.onSetup(work_folder);
            _xs.ensure("modules", {});
            this._web_server.onSetup(work_folder);

            //create the file to mark initialization
            fs.writeFileSync(initFilePath, Date.now().toString(), "utf-8");
        } else {
            this.init(work_folder);
        }
    }

    private create_xdb_storage(options: XDBOptions, work_folder: string): IXDBStorage {
        const root =
            path.resolve(
                options._root ??
                path.join(work_folder, "xdb")
            );
        if (options._type === "sqlite") {
            return new XDBStorageSqlite({
                dbPath:
                    options._sqlite?._db_path ??
                    path.join(root, "xdb.sqlite"),
                wal:
                    options._sqlite?._wal ?? true,
                busyTimeoutMs:
                    options._sqlite?._busy_timeout_ms ?? 5000,
                blobStorage:
                    new XDBStorageFS({ xdbFolder: root })
            });
        }

        return new XDBStorageFS({
            xdbFolder: root
        });
    }

    init(work_folder: string) {
        setXEventManager(XEventManager);
        this._work_folder = work_folder;
        _xs.init(work_folder);
        _xlog.log("XSettings xweb after init:", _xs.get("xweb"));
        this._web_server.init(work_folder);
        _xlog.log("Xpell Server initialization check ✅");
    }

    private applyWebSettingsOverrides(options: XNodeOptions) {
        const overrides: Partial<XWebSettings> = { ...(options._web_settings ?? {}) };
        if (options._port !== undefined) overrides["http-port"] = options._port;
        if (options._host !== undefined) overrides["listen-host"] = options._host;
        if (Object.keys(overrides).length === 0) return;

        const current = _xs.get("xweb");
        const merged = { ...(current ?? {}), ...overrides };
        _xs.set("xweb", merged);
    }

    private validateApplicationModules(modules: XModule[] = []) {
        const seen = new Set<string>();
        const duplicates = new Set<string>();

        for (const mod of modules) {
            const module_name = mod?._name;
            if (typeof module_name !== "string" || module_name.trim() === "") {
                throw new XNodeStartupError(
                    "E_XNODE_INVALID_MODULE",
                    "XNode.start option '_modules' must contain XModule instances with a non-empty '_name'.",
                    {
                        _module: module_name ?? null
                    }
                );
            }

            if (seen.has(module_name)) {
                duplicates.add(module_name);
            }
            seen.add(module_name);
        }

        if (duplicates.size > 0) {
            throw new XNodeStartupError(
                "E_XNODE_DUPLICATE_MODULES",
                "XNode.start option '_modules' contains duplicate module names.",
                {
                    _duplicates: Array.from(duplicates)
                }
            );
        }

    }

    private validateRouteContributors(routes: unknown, option = "_routes"): XWebRouteContributor[] {
        if (routes === undefined) return [];

        if (!Array.isArray(routes)) {
            throw new XNodeStartupError(
                "E_XNODE_INVALID_ROUTES",
                `XNode.start option '${option}' must be an array of route contributor functions.`,
                {
                    _received_type: typeof routes
                }
            );
        }

        for (let index = 0; index < routes.length; index += 1) {
            if (typeof routes[index] !== "function") {
                throw new XNodeStartupError(
                    "E_XNODE_INVALID_ROUTE_CONTRIBUTOR",
                    `XNode.start option '${option}' must contain only route contributor functions.`,
                    {
                        _index: index,
                        _received_type: typeof routes[index]
                    }
                );
            }
        }

        return routes as XWebRouteContributor[];
    }


    /**
     * Start once with exclusive Core ownership. Repeated live starts are idempotent.
     * Shutdown is terminal: the module graph is restarted only in a fresh process.
     */

    async start(options: XNodeOptions = {}): Promise<void> {
        if (this._stopping || this._terminal) {
            throw new XNodeStartupError("E_XNODE_RESTART_REQUIRES_PROCESS", "Restart XNode in a fresh process after shutdown.");
        }
        if (this._started) return;
        if (this._startup) return this._startup;
        if (_x.isRunning()) {
            throw new XNodeStartupError("E_XNODE_CORE_IN_USE", "XNode requires exclusive ownership of a fresh Core run.");
        }
        if (XNode._runtime_owner) {
            throw new XNodeStartupError("E_XNODE_RESTART_REQUIRES_PROCESS", "The previous XNode module graph requires a fresh process.");
        }
        if (this._web_server._web_server?.listening || this._web_server._secured_web_server?.listening) {
            throw new XNodeStartupError("E_XNODE_LISTENER_IN_USE", "XNode cannot acquire an already-running web server.");
        }
        this._defer_web_start = options._defer_web_start === true;
        const startup = this.startRuntime(options);
        this._startup = startup;
        try { await startup; }
        finally { this._startup = undefined; }
    }

    private async loadOwnedModule(module: XModule): Promise<void> {
        if (this._stopping) throw new XNodeStartupError("E_XNODE_STOPPING", "XNode is stopping.");
        await _x.loadModuleAsync(module);
        if (this._stopping) throw new XNodeStartupError("E_XNODE_STOPPING", "XNode is stopping.");
    }

    private async startRuntime(options: XNodeOptions): Promise<void> {
        markXpellMCPRuntimeStarting("xnode_module_graph_loading");
        const work_folder = options._work_folder ?? "./work";
        const application_modules = options._modules ?? [];
        try {
            this.validateApplicationModules(application_modules);
            const route_contributors = this.validateRouteContributors(options._routes);
            const pre_route_contributors = this.validateRouteContributors(options._pre_routes, "_pre_routes");
            this._bootstrap_started = true;

            if (!this._settings_events_bound) {
                this.bindSettingsEvents();
                this._settings_events_bound = true;
            }

            this._owns_settings = true;
            this.ensureSetup(work_folder);

            const acquired = _x.start(this._core_owner, options._schedule_frame ?? _xu.createDefaultScheduler(1));
            if (acquired === false) throw new XNodeStartupError("E_XNODE_CORE_IN_USE", "Core is already running.");
            this._owns_core = acquired === true;
            if (this._owns_core) XNode._runtime_owner = this;

            this.applyWebSettingsOverrides(options);

            const file_service = createFileServiceModule({
                _work_folder: this._work_folder
            });

            for (const route_contributor of pre_route_contributors) {
                this._web_server.useRoutes(route_contributor, "pre");
            }
            for (const route_contributor of route_contributors) {
                this._web_server.useRoutes(route_contributor);
            }
            this._web_server.useRoutes((app) => {
                mountFileServiceUploadRoutes(app, file_service);
            });
            if (!this._defer_web_start) {
                this._web_server.load();
                await this._web_server.start();
            }
            if (this._stopping) throw new XNodeStartupError("E_XNODE_STOPPING", "XNode is stopping.");
            /* -------------------------------------------------- */
            /* XDB                                                */
            /* -------------------------------------------------- */

            const xdb_options =
                options._xdb ?? {};

            const xdb_storage =
                this.create_xdb_storage(
                    xdb_options,
                    work_folder
                );
            this._xdb_storage = xdb_storage;

            XDB.init({
                storage: xdb_storage,
                enableCache: xdb_options._cache ?? true,
                workFolder: work_folder,
                embedder: xdb_options._embedder,
                vectorQuery: xdb_options._vector_query
            });
            await this.loadOwnedModule(XDB);
            await this.loadOwnedModule(new PingModule());
            await this.loadOwnedModule(new WormholesModule());
            await this.loadOwnedModule(new XAuthModule());
            await this.loadOwnedModule(new MCPModule());
            await this.loadOwnedModule(XAI);
            await this.loadOwnedModule(file_service);

            await this.loadOwnedModule(new XModuleCreatorModule({
                _work_folder: this._work_folder
            }));

            await this.loadOwnedModule(new XMutatorModule());

            for (const mod of application_modules) {
                await this.loadOwnedModule(mod);
            }

            await this.loadOwnedModule(new FlowManagerModule());
            this._entity_manager = new XEntityManager({
                _entity_provider_registry: options._entity_provider_registry,
                _provider_runtime_context: {
                    _postgresql: options._entity_postgresql ? createPostgreSQLRuntime(options._entity_postgresql) : undefined,
                    _work_folder:
                        this._work_folder,
                    _sqlite_require_full_durability: options._entity_sqlite?._require_full_durability === true
                }
            });
            await this.loadOwnedModule(this._entity_manager);
            await this.loadOwnedModule(new XPlanningModule());
            await this.loadOwnedModule(new XStudioModule());
            const server_xvm = new ServerXVMModule({ _work_folder: this._work_folder, _system_xapps_path: options._system_xapps_path,
                _assert_entity_registration: (app_id: string, env: string, entity: any, response: any) =>
                    this._entity_manager!.assertPostgreSQLRegistration(app_id, env, entity, response) });
            await this.loadOwnedModule(server_xvm);
            await this._entity_manager.assertPostgreSQLReady();

            this._started = true;
            markXpellMCPRuntimeReady("xnode_module_graph_loaded");
            _xem.fire("server:started", { work_folder: this._work_folder });
        } catch (error) {
            markXpellMCPRuntimeFailed("xnode_module_graph_failed", {
                _message: error instanceof Error ? error.message : String(error),
            });
            if (this._bootstrap_started) {
                this._stopping = true;
                try { await this.cleanupOwnedResources(); }
                catch (cleanup_error) { throw new AggregateError([error, cleanup_error], "XNode startup and cleanup failed"); }
            }
            throw error;
        }
    }




    /**
     * Bind the deferred web server after runtime boot and application admission.
     * In deferred mode server:started reports graph readiness only.
     */
    async startWeb(options: XWebStartOptions = {}): Promise<XWebListeningInfo> {
        if (!this._defer_web_start || !this._started || this._stopping || this._terminal) {
            throw new XNodeStartupError("E_XNODE_WEB_NOT_READY", "Deferred XNode runtime is not ready to bind.");
        }
        const { _assert_admitted, _upgrades = [] } = options;
        if ((_assert_admitted !== undefined && typeof _assert_admitted !== "function")
            || !Array.isArray(_upgrades) || [..._upgrades].some(hook => typeof hook !== "function")) {
            throw new TypeError("Invalid XNode.startWeb options");
        }
        if (this._web_start) {
            const active = this._web_start.options;
            if (active._assert_admitted !== _assert_admitted || active._upgrades?.length !== _upgrades.length
                || _upgrades.some((hook, index) => hook !== active._upgrades?.[index])) {
                throw new XNodeStartupError("E_XNODE_WEB_START_CONFLICT", "Deferred web start already has different options.");
            }
            return this._web_start.pending;
        }

        const selected = { _assert_admitted, _upgrades: [..._upgrades] };
        const pending = Promise.resolve().then(() => this.bindDeferredWeb(selected));
        this._web_start = { options: selected, pending };
        return pending;
    }

    private async bindDeferredWeb(options: XWebStartOptions): Promise<XWebListeningInfo> {
        try {
            if (this._stopping) throw new XNodeStartupError("E_XNODE_STOPPING", "XNode is stopping.");
            const web = this._web_server;
            web.load();
            this._starting_web = true;
            let started: Promise<string>;
            try { started = web.start(options); }
            finally { this._starting_web = false; }
            await started;
            if (this._stopping) throw new XNodeStartupError("E_XNODE_STOPPING", "XNode is stopping.");

            const http_address = web._web_server?.address();
            const https_address = web._secured_web_server?.address();
            if (!http_address || typeof http_address === "string" || https_address === null
                || typeof https_address === "string") {
                throw new XNodeStartupError("E_XNODE_WEB_ADDRESS", "Native listener address is unavailable.");
            }
            return {
                _host: web._web_settings["listen-host"],
                _port: http_address.port,
                _http_address: http_address,
                ...(https_address && { _https_port: https_address.port, _https_address: https_address }),
            };
        } catch (error) {
            try { await this.stop(); }
            catch (cleanup_error) {
                throw new AggregateError([error, cleanup_error], "XNode web startup and cleanup failed");
            }
            throw error;
        }
    }

    /**
     * Fence new work immediately, close owned resources, and settle an in-progress
     * startup. Application load hooks must settle; arbitrary user code is not cancelled.
     */
    /** Explicit native business-store authority, separate from generic node startup. */
    acquirePostgreSQLStoreOwner(options: PostgreSQLOwnerOptions) {
        if (!this._started || this._terminal || !this._entity_manager) throw new XNodeStartupError("E_XNODE_NOT_READY", "Native ownership requires a started node");
        return this._entity_manager.acquirePostgreSQLStoreOwner(options);
    }

    stop(): Promise<void> {
        if (this._shutdown) return this._shutdown;
        this._stopping = true;
        this._terminal = true;
        this._started = false;
        if (this._bootstrap_started) markXpellMCPRuntimeFailed("xnode_stopping");
        // Fence commands and future frames synchronously, before awaiting sockets.
        const core_failure = this.fenceOwnedCore();
        // Stop accepting HTTP/WS work even if an application load hook is still settling.
        const closing = this._bootstrap_started ? this._web_server.stop?.() : undefined;
        this._shutdown = (async () => {
            await Promise.allSettled([this._startup, closing]);
            try { await this.cleanupOwnedResources(); }
            catch (error) {
                if (core_failure) throw new AggregateError([core_failure.error, error], "XNode shutdown failed");
                throw error;
            }
            if (this._bootstrap_started) markXpellMCPRuntimeFailed("xnode_stopped");
            if (core_failure) throw core_failure.error;
        })();
        return this._shutdown;
    }

    private fenceOwnedCore(): { error: unknown } | undefined {
        if (!this._owns_core) return;
        this._owns_core = false;
        try { _x.stop(this._core_owner); }
        catch (error) { return { error }; }
    }

    private cleanupOwnedResources(): Promise<void> {
        if (this._cleanup) return this._cleanup;
        this._terminal = true;
        this._started = false;
        const core_failure = this.fenceOwnedCore();
        this._cleanup = (async () => {
            // These are the handles created by this bootstrap. Global provider
            // registries and application-owned stores/adapters are not ours to close.
            const results = await Promise.allSettled([
                this._bootstrap_started ? this._web_server.stop?.() : undefined,
                this._xdb_storage?.close(),
                this._entity_manager?.closePostgreSQLResources(),
            ]);
            if (this._owns_settings) { _xs.close(); this._owns_settings = false; }
            if (this._settings_events_bound) {
                _xem.removeOwner(this); this._settings_events_bound = false;
            }
            const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
            const errors = failures.map(r => r.reason);
            if (core_failure) errors.unshift(core_failure.error);
            if (errors.length) throw new AggregateError(errors, "XNode shutdown failed");
        })();
        return this._cleanup;
    }


    // this method bind to settings changes events
    // to apply changes dynamically
    private bindSettingsEvents() {
        _xem.on("settings:update", (data: any) => {
            let needRestart = false;

            if (needRestart) {
                _xlog.log(
                    "Settings changed. Restart required to apply changes."
                );
            }
        }, { _owner: this });

        _xem.on("settings:error", (err: any) => {
            _xlog.error("XpellServer settings error", err);
        }, { _owner: this });

        _xlog.log("Xpell settings events bound ✅");
    }
}

export default XNode;
