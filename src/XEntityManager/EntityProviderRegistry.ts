import { isDeepStrictEqual } from "node:util";
import type { XEntityManager } from "./XEntityManager.js";
import type {
    EntityProviderCapabilityName,
    EntityProviderConstructionOptions,
    EntityPhysicalIdentity,
    EntityProvider,
    EntityProviderRuntimeContext,
    EntityProviderType
} from "./EntityProvider.js";
import { MemoryEntityProvider } from "./MemoryEntityProvider.js";
import { MongoEntityProvider } from "./MongoEntityProvider.js";
import { SQLiteEntityProvider } from "./SQLiteEntityProvider.js";
import { XDBEntityProvider } from "./XDBEntityProvider.js";
import { PostgreSQLEntityProvider } from "./PostgreSQLEntityProvider.js";

type EntityProviderConstructor = new (
    opts: EntityProviderConstructionOptions
) => EntityProvider;

const builtins = new Map<string, EntityProviderConstructor>([
    ["xdb", XDBEntityProvider], ["memory", MemoryEntityProvider], ["sqlite", SQLiteEntityProvider],
    ["mongo", MongoEntityProvider], ["postgresql", PostgreSQLEntityProvider]
]);

type Factory = (options: EntityProviderConstructionOptions) => EntityProvider;
export type EntityProviderDescriptor = {
    readonly _version: 1;
    readonly _capabilities: readonly EntityProviderCapabilityName[];
};
const allowed = new Set<EntityProviderCapabilityName>([
    "hash-verification", "aggregation", "persistent-storage", "server-side-pagination",
    "exact-count", "unique-scalar-indexes", "query-operators", "runtime-entity-handle", "physical-unregister"
]);
const known = new Set<EntityProviderCapabilityName>([...allowed, "transactions", "operation-atomic-writes", "app-local-atomic-unit"]);

function immutableDefinition(value: any): any {
    const freeze = (obj: any) => {
        if (obj && typeof obj === "object" && !Object.isFrozen(obj)) {
            Object.freeze(obj);
            for (const field of Object.values(obj)) freeze(field);
        }
        return obj;
    };
    return freeze(structuredClone(value));
}

/** Owned by one trusted bootstrap. Never install as a module or serialize into command data. */
export class EntityProviderRegistry {
    #extensions = new Map<string, { factory: Factory, capabilities: Set<EntityProviderCapabilityName> }>();
    #commands = new WeakSet<object>();
    #instances = new WeakSet<object>();
    #sealed = false;

    registerProvider(name: string, factory: Factory, descriptor: EntityProviderDescriptor) {
        if (this.#sealed) throw new Error("provider registry sealed");
        if (typeof name !== "string" || !/^ext-[a-z][a-z0-9-]{0,47}$/.test(name) ||
            this.has(name) || typeof factory !== "function") throw new Error("invalid or duplicate provider");
        const names = descriptor?._capabilities;
        if (descriptor?._version !== 1 || !Array.isArray(names) || new Set(names).size !== names.length ||
            !names.every(n => allowed.has(n))) throw new Error("invalid provider descriptor");
        this.#extensions.set(name, { factory, capabilities: new Set(names) });
    }

    has(name: string) { return builtins.has(name) || this.#extensions.has(name); }
    seal() { this.#sealed = true; }

    // Only the exact ephemeral object is authoritative. No marker in params, ctx or JSON.
    bind(manager: XEntityManager, app: string, env: string, definition: unknown) {
        const cmd = { _params: { _app_id: app, _env: env, _entity: immutableDefinition(definition) } };
        this.#commands.add(cmd);
        return manager._register(cmd as any);
    }

    unbind(manager: XEntityManager, app: string, env: string, entity: string) {
        const cmd = { _params: { _app_id: app, _env: env, _entity: entity } };
        this.#commands.add(cmd);
        return manager._unregister(cmd as any);
    }

    consume(command: object) { return this.#commands.delete(command); }

    create(options: EntityProviderConstructionOptions): EntityProvider {
        const id = options._physical_identity;
        const ext = this.#extensions.get(id._provider);
        if (!this.#sealed || !ext || id._storage_scope !== "app") throw new Error("invalid provider placement");
        const provider = ext.factory({
            _physical_identity: Object.freeze({ ...id }),
            _definition: immutableDefinition(options._definition),
            _runtime_context: Object.freeze({ _work_folder: options._runtime_context!._work_folder })
        });
        if (!provider || this.#instances.has(provider) || typeof provider.dispose !== "function")
            throw new Error("invalid provider instance");
        this.#instances.add(provider);
        return provider;
    }

    validate(provider: EntityProvider, id: EntityPhysicalIdentity) {
        const expected = this.#extensions.get(id._provider)?.capabilities;
        const methods = ["init","syncSchema","add","get","find","count","update","delete","getSchema",
            "getRecords","getRecordCount","applyHashFilter","aggregate","getCapabilities","getCapability",
            "assertCapability","getPhysicalIdentity","getRuntimeEntityHandle","dispose"] as const;
        if (!expected || methods.some(k => typeof provider[k] !== "function") ||
            provider._provider !== id._provider || provider._provider_type !== id._provider_type ||
            provider._physical_entity_name !== id._physical_entity_name ||
            !isDeepStrictEqual(provider.getPhysicalIdentity(), id)) throw new Error("invalid provider identity");
        const caps = provider.getCapabilities();
        if (!Array.isArray(caps) || new Set(caps.map(c => c._name)).size !== caps.length ||
            caps.some(c => !known.has(c._name) || c._supported !== expected.has(c._name) ||
                !isDeepStrictEqual(c, provider.getCapability(c._name))) ||
            [...known].some(n => provider.getCapability(n)._supported !== expected.has(n)) ||
            [...expected].some(n => !caps.some(c => c._name === n && c._supported)))
            throw new Error("incompatible provider capabilities");
    }
}

export function resolveEntityProviderType(raw: unknown, registry?: EntityProviderRegistry): EntityProviderType {
    const name = String(raw ?? "xdb").trim().toLowerCase();
    if (builtins.has(name) || registry?.has(name)) return name as EntityProviderType;
    throw new Error(`unsupported entity storage provider: ${name}`);
}

export function createEntityProvider(
    definition: any, physical_identity: EntityPhysicalIdentity, runtime_context?: EntityProviderRuntimeContext,
    registry?: EntityProviderRegistry
): EntityProvider {
    registry?.seal();
    const Provider = builtins.get(physical_identity._provider);
    const options = { _definition: definition, _physical_identity: physical_identity, _runtime_context: runtime_context };
    if (Provider) return new Provider(options);
    if (registry?.has(physical_identity._provider)) return registry.create(options);
    throw new Error(`unsupported entity storage provider: ${physical_identity._provider}`);
}
