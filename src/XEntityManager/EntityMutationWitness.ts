import { types } from "node:util";
import { XError } from "@xpell/core";
import { localUnitGuid, resolveLocalUnitCapacity, validateLocalUnit,
    type EntityLocalUnit, type EntityLocalUnitCapacity, type EntityLocalUnitCapacityProfile,
    type EntityLocalUnitDurabilityAttestation, type EntityLocalUnitHashAcknowledgement,
    type EntityLocalUnitHashPolicy, type EntityLocalUnitOwnerContext, type EntityLocalUnitOwnership,
    type EntityLocalUnitStoreIdentity } from "./EntityLocalUnit.js";
import { resolve_entity_scope_identity } from "./EntityScope.js";
import type { PostgreSQLMaintenanceOptions } from "./PostgreSQLSchema.js";

/** Protocol declaration only. Consult RUNTIME_V1 before attempting native use. */
export const ENTITY_MUTATION_WITNESS_CAPABILITIES_V1 = Object.freeze({
    _contract: "entity-mutation-witness-v1", _version: 1,
    _backends: Object.freeze(["sqlite", "postgresql"] as const),
    _capacity_profiles: Object.freeze(["standard-v1", "expanded-v1"] as const),
    _read_profile: Object.freeze({ _page_records: 100, _page_bytes: 65536,
        _observation_records: 1000, _observation_bytes: 65536,
        _live_observations: 4, _observation_max_ms: 10000 } as const),
    _manifest_bytes: 65536, _commit_phase_max_ms: 5000
} as const);

/** G1 has no installer, native observation, guard issuer or executor. */
export const ENTITY_MUTATION_WITNESS_RUNTIME_V1 = Object.freeze({
    _contract: "entity-mutation-witness-v1", _version: 1, _available: false,
    _backends: Object.freeze([] as const), _reason: "native-persistence-unqualified"
} as const);

export type Guid = string;
export type Sha256 = string;
export type Decimal64 = string;
export type WriterPolicyV1 = "read-only" | "unit-only" | "ordinary-and-unit";
export type MutationManifestV1 = Readonly<{
    _contract: "entity-mutation-witness-v1"; _version: 1;
    _scope: Readonly<{ _app_id: string; _env: string }>;
    _definitions_sha256: Sha256;
    _entities: readonly Readonly<{ _entity: string; _physical_identity: string; _physical_entity_name: string;
        _table: string; _definition_sha256: Sha256; _append_only: boolean; _writer_policy: WriterPolicyV1 }>[];
}>;
export type InstallTargetV1 = Readonly<{ _backend: "sqlite"; _work_folder: string }> |
    Readonly<{ _backend: "postgresql"; _maintenance: PostgreSQLMaintenanceOptions;
        _owner_role: string; _backup_role: string; _verification_role: string }>;
declare const installationBrand: unique symbol, observationBrand: unique symbol, guardBrand: unique symbol;
export type MutationInstallationV1 = Readonly<{ [installationBrand]: true }>;
export type MutationObservationV1 = Readonly<{ [observationBrand]: true }>;
export type MutationGuardV1 = Readonly<{ [guardBrand]: true }>;
export type MutationInitializeOptionsV1 = Readonly<{
    _manifest: MutationManifestV1; _target: InstallTargetV1; _authorize_empty_store: true;
}>;
export type MutationInitializationV1 = Readonly<{
    _contract: "entity-mutation-witness-v1"; _version: 1; _generation: Guid;
    _manifest_sha256: Sha256; _protection_sha256: Sha256; _state: "protected";
    _installation: MutationInstallationV1;
}>;
export type MutationBindingOptionsV1 = Readonly<{
    _installation: MutationInstallationV1; _manifest: MutationManifestV1; _expected_generation: Guid;
    _capacity_profile: EntityLocalUnitCapacityProfile;
    _effect_entities: readonly Readonly<{ _entity: string; _write: boolean }>[];
    _hash_policy?: EntityLocalUnitHashPolicy; _owner_context?: EntityLocalUnitOwnerContext;
    _clock?: () => number; _fault?: (point: string) => void;
}>;
export type MutationDescriptorV1 = Readonly<{
    _contract: "entity-mutation-witness-v1"; _version: 1; _backend: "sqlite" | "postgresql";
    _scope: Readonly<{ _app_id: string; _env: string }>; _binding_id: Guid; _generation: Guid;
    _store_identity: EntityLocalUnitStoreIdentity; _manifest_sha256: Sha256; _protection_sha256: Sha256;
    _ownership: EntityLocalUnitOwnership; _capacity: EntityLocalUnitCapacity;
    _hash_policy: EntityLocalUnitHashPolicy | null;
    _read_profile: typeof ENTITY_MUTATION_WITNESS_CAPABILITIES_V1._read_profile;
}>;
export type MutationPageV1 = Readonly<{
    _page: number; _entity: string; _records: readonly Readonly<Record<string, unknown>>[];
    _entity_done: boolean; _done: boolean;
}>;
export type MutationErrorCodeV1 = `E_ENTITY_MUTATION_WITNESS_${
    "INPUT" | "UNAVAILABLE" | "CAPABILITY" | "CAPACITY" | "SOURCE" | "SCHEMA" | "PROTECTION" |
    "OWNER" | "OBSERVATION" | "INCOMPLETE" | "CAPTURE" | "EXPIRED" | "BUSY" | "SATURATED" |
    "CONFLICT" | "CONSTRAINT" | "OVERFLOW" | "ABORTED" | "UNCONFIRMED"}`;
export type MutationFailureV1 = Readonly<{
    _ok: false; _error: Readonly<{ _code: MutationErrorCodeV1; _effect: "none" | "aborted" | "unconfirmed";
        _unit_id: Guid | null; _record_ids: readonly Readonly<{ _entity: string; _id: Guid }>[] }>;
}>;
export type MutationReplyV1<T> = Readonly<{ _ok: true; _result: Readonly<T> }> | MutationFailureV1;
export type MutationReceiptV1 = Readonly<{
    _contract: "entity-mutation-witness-v1"; _version: 1; _commit: "confirmed"; _unit_id: Guid;
    _descriptor_sha256: Sha256; _read_revision: Decimal64; _commit_revision: Decimal64;
    _capture_sha256: Sha256; _write_at: string | null;
}>;
export type MutationCommitV1 = Readonly<{
    _records: readonly Readonly<{ _entity: string; _record: unknown }>[];
    _capacity: EntityLocalUnitCapacity; _hash: EntityLocalUnitHashAcknowledgement | null;
    _durability_attestation: EntityLocalUnitDurabilityAttestation; _witness: MutationReceiptV1;
}>;
export type BoundEntityMutationWitnessV1 = Readonly<{
    _descriptor: MutationDescriptorV1;
    begin: (value: Readonly<{ _valid_until: number }>) => Promise<MutationReplyV1<{ _observation: MutationObservationV1 }>>;
    readNext: (value: Readonly<{ _observation: MutationObservationV1 }>) => Promise<MutationReplyV1<MutationPageV1>>;
    seal: (value: Readonly<{ _observation: MutationObservationV1; _capture_sha256: Sha256 }>) =>
        Promise<MutationReplyV1<{ _guard: MutationGuardV1 }>>;
    commit: (value: Readonly<{ _guard: MutationGuardV1; _unit: EntityLocalUnit }>) => Promise<MutationReplyV1<MutationCommitV1>>;
    cancel: (value: Readonly<{ _observation: MutationObservationV1 }>) => Promise<void>;
    close: () => Promise<void>;
}>;

const prefix = "E_ENTITY_MUTATION_WITNESS_";
type Suffix = MutationErrorCodeV1 extends `${typeof prefix}${infer S}` ? S : never;
export const mutationWitnessError = (suffix: Suffix) => new XError(prefix + suffix, prefix + suffix);
const invalid = (): never => { throw mutationWitnessError("INPUT"); };
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/u.test(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const identifier = (v: unknown): v is string => typeof v === "string" && /^[a-z][a-z0-9_]{0,62}$/u.test(v);
const forbidden = new Set(["__proto__", "constructor", "prototype", "toJSON"]);

/** Internal DTO inspection; never reads an accessor or invokes a proxy trap. */
function fields(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || types.isProxy(value) || Array.isArray(value) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return invalid();
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of Reflect.ownKeys(value)) {
        if (typeof key !== "string" || forbidden.has(key)) return invalid();
        const d = Object.getOwnPropertyDescriptor(value, key)!;
        if (!d.enumerable || !("value" in d)) return invalid();
        result[key] = d.value;
    }
    return result;
}
function keys(value: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) {
    if (required.some(k => !Object.hasOwn(value, k)) || Object.keys(value).some(k => !required.includes(k) && !optional.includes(k))) invalid();
}

/** A bounded immutable JSON snapshot, before awaits, including exact canonical-byte accounting. */
function capture(value: unknown, maximumBytes = 65536): any {
    let bytes = 0;
    const seen = new Set<object>();
    const spend = (n: number) => { bytes += n; if (bytes > maximumBytes) invalid(); };
    const visit = (v: unknown, depth: number): any => {
        if (depth > 24) return invalid();
        if (v === null || typeof v === "boolean" || typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) {
            if (typeof v === "string" && v.length > maximumBytes) return invalid();
            spend(Buffer.byteLength(JSON.stringify(v))); return v;
        }
        if (!v || typeof v !== "object" || types.isProxy(v) || seen.has(v)) return invalid();
        seen.add(v);
        let out: any;
        if (Array.isArray(v)) {
            if (Object.getPrototypeOf(v) !== Array.prototype) return invalid();
            const length = Object.getOwnPropertyDescriptor(v, "length")!.value;
            if (length > (maximumBytes - 1) / 2 || Reflect.ownKeys(v).length !== length + 1) return invalid();
            spend(2 + Math.max(0, length - 1)); out = [];
            for (let i = 0; i < length; i++) {
                const d = Object.getOwnPropertyDescriptor(v, String(i));
                if (!d || !d.enumerable || !("value" in d)) return invalid();
                out.push(visit(d.value, depth + 1));
            }
        } else {
            const data = fields(v), names = Object.keys(data).sort();
            spend(2 + Math.max(0, names.length - 1)); out = Object.create(null);
            for (const k of names) {
                spend(Buffer.byteLength(JSON.stringify(k)) + 1); out[k] = visit(data[k], depth + 1);
            }
        }
        seen.delete(v); return Object.freeze(out);
    };
    return visit(value, 0);
}

/** Internal structural validation only. Native catalog/definition checks belong to G2+. */
export function captureMutationManifestV1(raw: unknown): MutationManifestV1 {
    const m = capture(raw); keys(fields(m), ["_contract", "_version", "_scope", "_definitions_sha256", "_entities"]);
    if (m._contract !== "entity-mutation-witness-v1" || m._version !== 1 || !digest(m._definitions_sha256)) invalid();
    keys(fields(m._scope), ["_app_id", "_env"]);
    if (!text(m._scope._app_id) || !text(m._scope._env) || !Array.isArray(m._entities) || !m._entities.length) invalid();
    const logical = new Set(), physical = new Set(), tables = new Set(); let last: string | undefined;
    for (const e of m._entities) {
        keys(fields(e), ["_entity", "_physical_identity", "_physical_entity_name", "_table", "_definition_sha256", "_append_only", "_writer_policy"]);
        if (!text(e._entity) || !text(e._table) || !digest(e._definition_sha256) || typeof e._append_only !== "boolean" ||
            !["read-only", "unit-only", "ordinary-and-unit"].includes(e._writer_policy)) invalid();
        let resolved;
        try { resolved = resolve_entity_scope_identity({ ...m._scope, _entity_id: e._entity, _provider: "sqlite", _storage_scope: "app" }); }
        catch { return invalid(); }
        if (resolved._app_id !== m._scope._app_id || resolved._env !== m._scope._env || resolved._logical_entity_id !== e._entity ||
            resolved._physical_identity !== e._physical_identity || resolved._physical_entity_name !== e._physical_entity_name ||
            (last !== undefined && last >= e._physical_identity) || logical.has(e._entity) || physical.has(e._physical_entity_name) || tables.has(e._table)) invalid();
        logical.add(e._entity); physical.add(e._physical_entity_name); tables.add(e._table); last = e._physical_identity;
    }
    return m;
}

function validateTarget(raw: unknown, manifest: MutationManifestV1) {
    // Maintenance definitions retain their existing size contract; only the manifest/unit byte caps are new protocol bounds.
    const t = capture(raw, Infinity);
    const reserved = t?._backend === "sqlite" ? ["entity_mutation_witness_meta", "xpell_mutation_origin_v1"] :
        ["ep_mutation_witness", "ep_mutation_witness_row_v1", "ep_mutation_witness_truncate_v1"];
    if (manifest._entities.some(e => reserved.includes(e._table))) invalid();
    if (t?._backend === "sqlite") {
        keys(fields(t), ["_backend", "_work_folder"]);
        if (!text(t._work_folder)) invalid();
        return;
    }
    keys(fields(t), ["_backend", "_maintenance", "_owner_role", "_backup_role", "_verification_role"]);
    if (t._backend !== "postgresql" || ![t._owner_role, t._backup_role, t._verification_role].every(identifier)) invalid();
    const m = t._maintenance; keys(fields(m), ["_connection", "_runtime_role", "_entities"]);
    if (!identifier(m._runtime_role) || new Set([m._runtime_role, t._owner_role, t._backup_role, t._verification_role]).size !== 4 ||
        !Array.isArray(m._entities) || !m._entities.length) invalid();
    const c = m._connection;
    keys(fields(c), ["_connection_string_env", "_database", "_schema", "_expected_store_id", "_expected_inventory_sha256", "_tls"],
        ["_expected_schema_version", "_pool", "_timeouts"]);
    if (typeof c._connection_string_env !== "string" || !/^[A-Z][A-Z0-9_]*$/u.test(c._connection_string_env) ||
        !identifier(c._database) || !identifier(c._schema) || !localUnitGuid(c._expected_store_id) || !digest(c._expected_inventory_sha256) ||
        (Object.hasOwn(c, "_expected_schema_version") && ![1, 2, 3, 4].includes(c._expected_schema_version))) invalid();
    keys(fields(c._tls), ["_mode"], ["_ca_file"]);
    if (!["verify", "isolated-loopback"].includes(c._tls._mode) || (Object.hasOwn(c._tls, "_ca_file") && typeof c._tls._ca_file !== "string")) invalid();
    const boundedOptions = (v: any, limits: Record<string, readonly [number, number]>) => {
        keys(fields(v), [], Object.keys(limits));
        for (const [k, n] of Object.entries(v)) {
            if (!Number.isSafeInteger(n) || (n as number) < limits[k][0] || (n as number) > limits[k][1]) invalid();
        }
    };
    if (Object.hasOwn(c, "_pool")) boundedOptions(c._pool, { _max: [1, 64], _max_waiting: [0, 256] });
    if (Object.hasOwn(c, "_timeouts")) boundedOptions(c._timeouts, { _acquire_ms: [1, 60000], _connect_ms: [1, 60000],
        _statement_ms: [1, 60000], _lock_ms: [1, 60000], _idle_transaction_ms: [1, 60000], _idle_ms: [1, 300000], _drain_ms: [1, 60000] });
    const seen = new Set();
    if (m._entities.length !== manifest._entities.length) invalid();
    for (const e of m._entities) {
        keys(fields(e), ["_definition", "_physical_identity"]);
        fields(e._definition);
        const p = e._physical_identity;
        keys(fields(p), ["_logical_entity_id", "_physical_identity", "_physical_entity_name", "_physical_entity_encoding", "_provider", "_provider_type",
            "_storage_scope", "_is_global_storage", "_is_scoped_storage"], ["_registry_key", "_app_id", "_env"]);
        for (const k of ["_logical_entity_id", "_physical_identity", "_physical_entity_name", "_physical_entity_encoding", "_provider_type"]) if (!text(p[k])) invalid();
        const covered = manifest._entities.find(v => v._entity === p._logical_entity_id);
        let expected;
        try { expected = resolve_entity_scope_identity({ ...manifest._scope, _entity_id: p._logical_entity_id, _provider: "postgresql" }); }
        catch { return invalid(); }
        if (!covered || seen.has(covered._entity) || e._definition._id !== covered._entity ||
            covered._physical_identity !== p._physical_identity || covered._physical_entity_name !== p._physical_entity_name ||
            Object.keys(p).some(k => p[k] !== (expected as any)[k])) invalid();
        seen.add(p._logical_entity_id);
    }
    // Deliberately no poolConfiguration: it resolves credentials, CA files and connections.
}

export function refuseMutationInitializationV1(raw: unknown): never {
    const o = fields(raw); keys(o, ["_manifest", "_target", "_authorize_empty_store"]);
    const manifest = captureMutationManifestV1(o._manifest); validateTarget(o._target, manifest);
    if (o._authorize_empty_store !== true) invalid();
    throw mutationWitnessError("UNAVAILABLE");
}

// No G1 code can populate this registry. There is deliberately no factory/test issuer.
const installations = new WeakMap<object, never>();
export function refuseMutationBindingV1(raw: unknown): never {
    const o = fields(raw);
    keys(o, ["_installation", "_manifest", "_expected_generation", "_capacity_profile", "_effect_entities"],
        ["_hash_policy", "_owner_context", "_clock", "_fault"]);
    const manifest = captureMutationManifestV1(o._manifest);
    if (!localUnitGuid(o._expected_generation)) invalid();
    if (o._capacity_profile !== "standard-v1" && o._capacity_profile !== "expanded-v1") throw mutationWitnessError("CAPACITY");
    const capacity = resolveLocalUnitCapacity(o._capacity_profile), effects = capture(o._effect_entities);
    if (!Array.isArray(effects) || !effects.length || effects.length > capacity._limits._entities) throw mutationWitnessError("CAPACITY");
    const seen = new Set();
    for (const e of effects) {
        keys(fields(e), ["_entity", "_write"]);
        const covered = manifest._entities.find(m => m._entity === e._entity);
        if (!covered || seen.has(e._entity) || typeof e._write !== "boolean" || (e._write && covered._writer_policy === "read-only")) invalid();
        seen.add(e._entity);
    }
    if ((Object.hasOwn(o, "_hash_policy") && o._hash_policy !== "create-and-preserve-v1") ||
        (Object.hasOwn(o, "_clock") && typeof o._clock !== "function") || (Object.hasOwn(o, "_fault") && typeof o._fault !== "function")) invalid();
    if (!o._installation || typeof o._installation !== "object" || !installations.has(o._installation)) throw mutationWitnessError("CAPABILITY");
    throw mutationWitnessError("UNAVAILABLE");
}

/** New contract's stricter unit capture; never changes the legacy DTO or validator. */
export function captureMutationUnitV1(raw: unknown, profile: EntityLocalUnitCapacityProfile = "standard-v1"): EntityLocalUnit {
    const captured = capture(raw);
    if (!Object.hasOwn(fields(captured), "_valid_until") || !Array.isArray(captured._records) ||
        captured._records.some((r: unknown) => !Object.hasOwn(fields(r), "_expect"))) invalid();
    if (Object.hasOwn(captured, "_lease")) fields(captured._lease);
    try { return capture(validateLocalUnit(captured, resolveLocalUnitCapacity(profile)._limits)); }
    catch { return invalid(); }
}

/** Internal parser for the emitted Decimal64 contract. Never converts through a JS number. */
export function mutationDecimal64V1(raw: unknown): Decimal64 {
    if (typeof raw !== "string" || !/^(0|[1-9][0-9]*)$/u.test(raw) || raw.length > 19 ||
        (raw.length === 19 && raw > "9223372036854775807")) return invalid();
    return raw;
}

const commandFields = {
    begin: ["_binding_key", "_valid_until"], "read-next": ["_binding_key", "_observation_key"],
    seal: ["_binding_key", "_observation_key", "_capture_sha256"], commit: ["_binding_key", "_guard_key", "_unit"],
    cancel: ["_binding_key", "_observation_key"], close: ["_binding_key"]
} as const;
export type MutationPrivateOperationV1 = keyof typeof commandFields;
/** G1 denial dispatch only. No cursor state or transaction can be reached. */
export function refuseMutationCommandV1(op: MutationPrivateOperationV1, command: unknown): MutationFailureV1 {
    let suffix: Suffix = "INPUT";
    try {
        const c = fields(command);
        if (Object.hasOwn(c, "_ctx")) throw mutationWitnessError("CAPABILITY");
        const p = fields(c._params); keys(p, commandFields[op]);
        for (const k of commandFields[op]) if (k.endsWith("_key") && !localUnitGuid(p[k])) invalid();
        if (op === "begin" && (typeof p._valid_until !== "number" || !Number.isSafeInteger(p._valid_until) || p._valid_until < 0)) invalid();
        if (op === "seal" && !digest(p._capture_sha256)) invalid();
        if (op === "commit") captureMutationUnitV1(p._unit);
        suffix = "CAPABILITY"; // Even perfectly spelled keys were never issued by this G1 runtime.
    } catch (e) {
        // Never inspect caller-supplied errors or their properties; only this parser throws these XErrors.
        if (e instanceof XError && e._code === prefix + "CAPABILITY") suffix = "CAPABILITY";
    }
    return Object.freeze({ _ok: false, _error: Object.freeze({ _code: (prefix + suffix) as MutationErrorCodeV1,
        _effect: "none", _unit_id: null, _record_ids: Object.freeze([]) }) });
}
