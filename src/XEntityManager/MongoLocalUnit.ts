import { randomUUID } from "node:crypto";
import type { Connection, ClientSession } from "mongoose";
import { XError } from "@xpell/core";
import { localUnitCanonical, localUnitError, localUnitGuid, localUnitHash } from "./EntityLocalUnit.js";
import type { EntityPhysicalIdentity } from "./EntityProvider.js";

/** Trusted, explicit replica-set-only policy. No automatic topology conversion. */
export type MongoAtomicPolicy = Readonly<{
    _store_id: string; _replica_set: string; _database: string; _timeout_ms: number;
}>;
export const MONGO_ATOMIC_META = "__xpell_entity_atomic_v1";
export const MONGO_ATOMIC_DURABILITY = Object.freeze({ _backend: "mongo", _profile: "mongo-majority-journaled-v1" });
export const mongoAtomicError = (code = "E_ENTITY_MONGO_ATOMIC_UNSUPPORTED") => new XError(code, code);

export function resolveMongoAtomicPolicy(value: unknown): MongoAtomicPolicy | undefined {
    if (value === undefined) return undefined;
    const v = value as any;
    if (!v || Object.keys(v).some(k => !["_store_id", "_replica_set", "_database", "_timeout_ms"].includes(k)) ||
        !localUnitGuid(v._store_id) || typeof v._replica_set !== "string" || !/^[A-Za-z0-9_-]+$/.test(v._replica_set) ||
        typeof v._database !== "string" || !/^[A-Za-z0-9_-]+$/.test(v._database) ||
        !Number.isSafeInteger(v._timeout_ms) || v._timeout_ms < 100 || v._timeout_ms > 30000) throw mongoAtomicError("E_ENTITY_MONGO_ATOMIC_CONFIG");
    return Object.freeze({ _store_id: v._store_id, _replica_set: v._replica_set, _database: v._database, _timeout_ms: v._timeout_ms });
}

export function mongoAtomicScope(identity: EntityPhysicalIdentity): string {
    const parts = identity._physical_identity.split("::");
    if (identity._provider !== "mongo" || identity._storage_scope !== "app" || parts.length !== 4 || parts[0] !== "app") {
        throw localUnitError("E_ENTITY_LOCAL_UNIT_STORAGE");
    }
    return parts.slice(0, 3).join("::");
}

export type MongoAtomicManifest = Readonly<{
    _identity: string; _collection: string; _schema_sha256: string; _indexes: string; _uuid: string;
}>;
export type MongoAtomicState = Readonly<{
    _connection: Connection; _policy: MongoAtomicPolicy; _scope: string;
    _manifest: readonly MongoAtomicManifest[]; _inventory_sha256: string;
}>;

export function assertMongoAtomicConnection(connection: Connection, policy: MongoAtomicPolicy) {
    const options = connection.getClient().options;
    if (connection.readyState !== 1 || connection.db?.databaseName !== policy._database ||
        options.retryReads !== false || options.retryWrites !== false || options.maxAdaptiveRetries !== 0 ||
        options.monitorCommands !== true ||
        options.socketTimeoutMS !== policy._timeout_ms || options.connectTimeoutMS !== policy._timeout_ms ||
        options.waitQueueTimeoutMS !== policy._timeout_ms || options.serverSelectionTimeoutMS !== policy._timeout_ms) throw mongoAtomicError("E_ENTITY_MONGO_ATOMIC_CONFIG");
}

/** Real writer checks, not a URI/capability assertion. Missing administrative visibility fails closed. */
export async function verifyMongoAtomicConnection(connection: Connection, policy: MongoAtomicPolicy) {
    assertMongoAtomicConnection(connection, policy);
    try {
        const admin = connection.db!.admin();
        const hello = await admin.command({ hello: 1 });
        const version = await admin.command({ getParameter: 1, featureCompatibilityVersion: 1 });
        const status = await admin.command({ serverStatus: 1 });
        const config = await admin.command({ replSetGetConfig: 1 });
        if (hello.setName !== policy._replica_set || hello.msg === "isdbgrid" || !hello.isWritablePrimary ||
            !Number.isFinite(hello.logicalSessionTimeoutMinutes) || !/^8\./.test(version.featureCompatibilityVersion?.version) ||
            status.storageEngine?.name !== "wiredTiger" || status.storageEngine?.persistent !== true ||
            config.config?.writeConcernMajorityJournalDefault !== true ||
            config.config?.members?.some((member: any) => member.arbiterOnly === true)) throw mongoAtomicError();
    } catch (error) {
        if (error instanceof XError) throw error;
        throw mongoAtomicError();
    }
}

export async function readMongoAtomicState(connection: Connection, policy: MongoAtomicPolicy, scope: string): Promise<MongoAtomicState> {
    await verifyMongoAtomicConnection(connection, policy);
    const meta = connection.db!.collection(MONGO_ATOMIC_META);
    const store = await meta.findOne({ _id: "store" } as any, { readConcern: { level: "majority" } });
    const row = await meta.findOne({ _id: scope } as any, { readConcern: { level: "majority" } });
    if (!store || store._store_id !== policy._store_id || store._version !== 1 || store._database !== policy._database ||
        store._replica_set !== policy._replica_set || !row || row._store_id !== policy._store_id || !Array.isArray(row._manifest) ||
        row._inventory_sha256 !== localUnitHash(row._manifest)) throw mongoAtomicError("E_ENTITY_MONGO_ATOMIC_STORE");
    return Object.freeze({ _connection: connection, _policy: policy, _scope: scope,
        _manifest: Object.freeze(row._manifest.map((v: any) => Object.freeze({ ...v }))), _inventory_sha256: row._inventory_sha256 });
}

export function sameMongoAtomicState(a: MongoAtomicState, b: MongoAtomicState) {
    if (a._connection !== b._connection || a._scope !== b._scope ||
        localUnitCanonical(a._policy) !== localUnitCanonical(b._policy) || a._inventory_sha256 !== b._inventory_sha256) {
        throw localUnitError("E_ENTITY_LOCAL_UNIT_STORAGE");
    }
}

export function mongoAtomicFailure(error: any): XError {
    if (error instanceof XError) return error;
    return mongoAtomicError(error?.code === 11000 ? "E_ENTITY_LOCAL_UNIT_CONSTRAINT" :
        [112, 244, 251].includes(error?.code) || error?.hasErrorLabel?.("TransientTransactionError") ? "E_ENTITY_LOCAL_UNIT_CONFLICT" :
        error?.name === "ValidationError" || error?.name === "CastError" ? "E_ENTITY_LOCAL_UNIT_SCHEMA" : "E_ENTITY_MONGO_ATOMIC_FAILED");
}

/** One body and one COMMIT submission. Never exposes a session through the public command API. */
export async function executeMongoAtomic<T>(state: MongoAtomicState, action: (session: ClientSession) => Promise<T>, beforeCommit: () => void): Promise<T> {
    const { _connection: connection, _policy: policy } = state;
    await verifyMongoAtomicConnection(connection, policy);
    const session = await connection.startSession();
    const deadline = Date.now() + policy._timeout_ms;
    const client = connection.getClient();
    let attempts = 0, acknowledged = false, request: { _id: number; _address: string } | undefined;
    const started = (event: any) => {
        if (event.commandName !== "commitTransaction" || !event.command.lsid?.id ||
            String(event.command.lsid.id) !== String(session.id?.id)) return;
        attempts++;
        request = { _id: event.requestId, _address: String(event.connectionId) };
    };
    const succeeded = (event: any) => {
        if (event.commandName !== "commitTransaction" || event.requestId !== request?._id ||
            String(event.connectionId) !== request?._address) return;
        // Independently verify the matched native durability acknowledgement.
        // Retain only acknowledgement facts, never the command/reply or business data.
        acknowledged = event.reply?.ok === 1 && !event.reply.writeConcernError &&
            !event.reply.writeErrors?.length && !event.reply.errorLabels?.length;
    };
    client.on("commandStarted", started);
    client.on("commandSucceeded", succeeded);
    let submitted = false, failed = false;
    try {
        session.startTransaction({ readPreference: "primary", readConcern: { level: "snapshot" },
            writeConcern: { w: "majority", j: true, wtimeoutMS: policy._timeout_ms }, maxCommitTimeMS: policy._timeout_ms });
        const meta = connection.db!.collection(MONGO_ATOMIC_META);
        // The first transactional operation must actually change this persisted anchor.
        // All qualified CRUD and guard-only units take this same write conflict barrier.
        const locked = await meta.updateOne({ _id: state._scope, _store_id: policy._store_id,
            _inventory_sha256: state._inventory_sha256 } as any, { $set: { _lock_token: randomUUID() } }, { session });
        if (locked.matchedCount !== 1 || locked.modifiedCount !== 1) throw mongoAtomicError("E_ENTITY_MONGO_ATOMIC_STORE");
        const store = await meta.findOne({ _id: "store" } as any, { session });
        const anchor = await meta.findOne({ _id: state._scope } as any, { session });
        if (!store || store._store_id !== policy._store_id || store._version !== 1 || store._database !== policy._database ||
            store._replica_set !== policy._replica_set || !anchor || localUnitHash(anchor._manifest) !== state._inventory_sha256) {
            throw mongoAtomicError("E_ENTITY_MONGO_ATOMIC_STORE");
        }
        const result = await action(session);
        assertMongoAtomicConnection(connection, policy);
        if (Date.now() >= deadline) throw mongoAtomicError("E_ENTITY_MONGO_ATOMIC_TIMEOUT");
        beforeCommit(); // Synchronous final registration/lease/expiry guard, with no intervening await.
        submitted = true;
        await session.commitTransaction();
        if (attempts !== 1 || !acknowledged) throw mongoAtomicError("E_ENTITY_MONGO_WRITE_UNCERTAIN");
        return result;
    } catch (error) {
        failed = true;
        if (!submitted) {
            try { if (session.inTransaction()) await session.abortTransaction(); } catch { /* No COMMIT was submitted. */ }
            throw mongoAtomicFailure(error);
        }
        // An unsuccessful cleanup/abort after submission can never establish rollback.
        throw mongoAtomicError("E_ENTITY_MONGO_WRITE_UNCERTAIN");
    } finally {
        client.removeListener("commandStarted", started);
        client.removeListener("commandSucceeded", succeeded);
        try { await session.endSession(); }
        catch { if (!failed) throw localUnitError("E_ENTITY_LOCAL_UNIT_RESULT_UNCERTAIN"); }
    }
}
