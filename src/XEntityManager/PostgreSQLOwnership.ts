import { recoveryState, verifyQuarantineRoles } from "./PostgreSQLRecovery.js";
import { verifyPostgreSQLTargetAdmission, type PostgreSQLSourceAuthority } from "./PostgreSQLSourceRetirement.js";
import { createHash, randomUUID } from "node:crypto";
import { checkTrackingLayout } from "./PostgreSQLChanges.js";
import { Client } from "pg";
import type { EntityPhysicalIdentity } from "./EntityProvider.js";
import { localUnitError, type EntityLocalUnitOwnerContext, type EntityLocalUnitOwnership } from "./EntityLocalUnit.js";
import type { PostgreSQLUnitFence } from "./PostgreSQLLocalUnit.js";
import { pgNamespace, poolConfiguration, sanitizedPGError, type PostgreSQLConnectionOptions } from "./PostgreSQLRuntime.js";
import { MIGRATION_CHECKSUMS } from "./PostgreSQLSchema.js";
import { canonicalJSON, pgError } from "./PostgreSQLValues.js";

export type PostgreSQLOwnerPolicy = Readonly<{ _entity: string; _unit_write: boolean; _ordinary_write: boolean }>;
export type PostgreSQLOwnerOptions = Readonly<{
    _connection: string; _app_id: string; _env: string; _owner_connection_string_env: string;
    _entities: readonly PostgreSQLOwnerPolicy[];
    _restore_verification_only?:true; _restore_source?:PostgreSQLSourceAuthority;
}>;
declare const pauseBrand: unique symbol;
export type PostgreSQLWritePause = Readonly<{ [pauseBrand]: true }>;
export type PostgreSQLStoreOwner = Readonly<{
    _context: EntityLocalUnitOwnerContext; _ownership: EntityLocalUnitOwnership;
    assertOwned(): void; probe(): Promise<void>;
    quiesce(): Promise<PostgreSQLWritePause>; resume(pause: PostgreSQLWritePause): void;
    onLost(listener: () => void): () => void; close(): Promise<void>;
}>;
export type OwnerRegistration = {
    check(): void;
    verify(): Promise<void>;
    appendOnly(name: string): boolean;
};
type OwnerHost = {
    _registration?: OwnerRegistration;
    _verify_runtime(): Promise<void>;
    _table(identity: EntityPhysicalIdentity): string;
    _runtime: object; _connection: PostgreSQLConnectionOptions;
    _runtime_connection_string: string;
    _identities: readonly EntityPhysicalIdentity[];
    _is_closed: () => boolean; _drain_close: () => Promise<void>;
};
/** Validate effective permissions with the existing two principals. No repair or trial DML. */
async function verifyReadiness(client: Client, host: OwnerHost, policy: ReadonlyMap<string, PostgreSQLOwnerPolicy>, readOnly: boolean) {
    const registration = host._registration;
    if (!registration) return; // Native recovery-only entry uses the independent target proof.
    await registration.verify();
    await host._verify_runtime();
    const c = host._connection, runtime = decodeURIComponent(new URL(host._runtime_connection_string).username);
    if(c._expected_schema_version===5) await checkTrackingLayout(client,c._schema,runtime,readOnly);
    const expected = host._identities.map(identity => {
        const mask = policy.get(identity._physical_identity);
        if (!mask || mask._entity !== identity._logical_entity_id) throw pgError("PLACEMENT");
        return { name: host._table(identity), append_only: registration.appendOnly(mask._entity),
            ordinary: mask._ordinary_write, writable: mask._ordinary_write || mask._unit_write };
    });
    // The native provisioner issues table grants. Column-only grants cannot
    // establish complete coverage, but individual columns can violate a denial.
    const result = await client.query(`WITH required AS (
        SELECT * FROM jsonb_to_recordset($3::jsonb) AS x(name text, append_only boolean, ordinary boolean, writable boolean)
    ), principals AS (
        SELECT r.oid, r.rolname FROM pg_roles r WHERE r.rolname IN ($1, current_user)
        AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
        AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
        AND has_schema_privilege(r.oid,$2,'USAGE') AND NOT has_schema_privilege(r.oid,$2,'CREATE')
        AND NOT has_database_privilege(r.oid,current_database(),'CREATE,TEMP')
    )
    SELECT current_user=session_user AND current_user=$5 AND (SELECT count(*) FROM principals)=2
        AND count(*)=(SELECT count(*) FROM required)
        AND bool_and(
            t.relkind='r' AND NOT t.relrowsecurity AND NOT t.relforcerowsecurity
            AND NOT pg_has_role($1,t.relowner,'MEMBER') AND NOT pg_has_role(current_user,t.relowner,'MEMBER')
            AND has_table_privilege($1,t.oid,'SELECT')
            AND (NOT x.writable OR has_table_privilege($1,t.oid,'INSERT'))
            AND (x.append_only OR $4 OR has_table_privilege($1,t.oid,'UPDATE'))
            AND (NOT x.ordinary OR x.append_only OR has_table_privilege($1,t.oid,'DELETE'))
            AND (NOT (x.append_only OR $4) OR NOT (has_any_column_privilege($1,t.oid,'UPDATE') OR has_table_privilege($1,t.oid,'DELETE')))
            AND (NOT $4 OR NOT has_any_column_privilege($1,t.oid,'INSERT'))
            AND NOT has_table_privilege($1,t.oid,'TRIGGER,TRUNCATE,MAINTAIN,DELETE WITH GRANT OPTION')
            AND NOT has_any_column_privilege($1,t.oid,'REFERENCES,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,SELECT WITH GRANT OPTION')
            AND NOT has_table_privilege(current_user,t.oid,'TRIGGER,TRUNCATE,MAINTAIN,DELETE')
            AND NOT has_any_column_privilege(current_user,t.oid,'SELECT,INSERT,UPDATE,REFERENCES')
            AND NOT EXISTS (SELECT FROM pg_trigger g WHERE g.tgrelid=t.oid AND NOT g.tgisinternal AND g.tgenabled<>'O')
        ) AS ok
        FROM required x JOIN pg_namespace n ON n.nspname=$2 JOIN pg_class t ON t.relnamespace=n.oid AND t.relname=x.name`,
        [runtime,c._schema,JSON.stringify(expected),readOnly,(client as any).connectionParameters.user]);
    if (result.rows[0]?.ok !== true) throw pgError("ROLE");
    registration.check();
}

const contexts = new WeakMap<object, NativePostgreSQLOwner>();
const pauses = new WeakMap<object, NativePostgreSQLOwner>();
const denied = () => localUnitError("E_ENTITY_LOCAL_UNIT_FENCED");

/** Provider/manager-only native authority. Not a client/SQL handle or exported package class. */
export class NativePostgreSQLOwner {
    readonly frame: PostgreSQLUnitFence;
    readonly policies: ReadonlyMap<string, PostgreSQLOwnerPolicy>;
    readonly handle: PostgreSQLStoreOwner;
    #client: Client;
    #host: OwnerHost;
    #active = 0;
    #paused = false;
    #pauseCount = 0;
    readGeneration() { return this.#pauseCount; }
    #pause?: PostgreSQLWritePause;
    #drained = new Set<() => void>();
    #lost = new Set<() => void>();
    #probe?: Promise<void>;
    #closing?: Promise<void>;
    #key: bigint;
    #sessionClosed = false;
    #predecessor?:PostgreSQLSourceAuthority;
    async verifyPredecessor() {
        this.assertOwned();
        if(this.#predecessor) await verifyPostgreSQLTargetAdmission({
            _connection:this.#host._connection,_source_authority:this.#predecessor
        });
        this.assertOwned();
    }
    #jobs = new Set<Promise<unknown>>();
    #endpoint: readonly string[];

    private constructor(client: Client, host: OwnerHost, policy: Map<string, PostgreSQLOwnerPolicy>,
        key: bigint, owner: string, epoch: string, endpoint: readonly string[], incarnation?:string, readOnly=false) {
        this.#client = client; this.#host = host; this.#key = key;
        this.#endpoint = endpoint;
        this.policies = policy;
        this.frame = { _store_id: host._connection._expected_store_id, _owner_id: owner, _epoch: epoch, _revoked: false, ...(incarnation?{_incarnation:incarnation,_read_only:readOnly}:{}) };
        const context = Object.freeze({}) as EntityLocalUnitOwnerContext;
        contexts.set(context, this);
        this.handle = Object.freeze({ _context: context,
            _ownership: Object.freeze({ _mode: "epoch-v1" as const, _owner_id: owner, _epoch: epoch }),
            assertOwned: () => this.assertOwned(), probe: () => this.probe(),
            quiesce: () => this.quiesce(), resume: (p: PostgreSQLWritePause) => this.resume(p),
            onLost: (listener: () => void) => { this.assertOwned(); this.#lost.add(listener); return () => { this.#lost.delete(listener); }; },
            close: () => this.close() });
        client.on("error", () => this.revoke());
        client.on("end", () => this.revoke());
    }

    static async acquire(host: OwnerHost, options: PostgreSQLOwnerOptions): Promise<NativePostgreSQLOwner> {
        if (host._is_closed() || ![3,4,5].includes(host._connection._expected_schema_version??1) ||
            !/^[A-Z][A-Z0-9_]*$/.test(options._owner_connection_string_env)) throw denied();
        const original = poolConfiguration(host._connection);
        if (original.connectionString !== host._runtime_connection_string) throw pgError("CONFIG_CONFLICT");
        const config = { ...host._connection, _connection_string_env: options._owner_connection_string_env };
        const ownerConfig = poolConfiguration(config);
        const a = new URL(original.connectionString!), b = new URL(ownerConfig.connectionString!);
        if (a.hostname !== b.hostname || (a.port || "5432") !== (b.port || "5432") || a.pathname !== b.pathname ||
            a.username === b.username) throw pgError("ROLE");
        const policy = new Map<string, PostgreSQLOwnerPolicy>();
        if (!options._entities.length || options._entities.length !== host._identities.length) throw denied();
        for (const p of options._entities) {
            if (Object.keys(p).sort().join() !== "_entity,_ordinary_write,_unit_write" ||
                typeof p._ordinary_write !== "boolean" || typeof p._unit_write !== "boolean") throw denied();
            const identity = host._identities.find(i => i._logical_entity_id === p._entity);
            if (!identity || policy.has(identity._physical_identity)) throw denied();
            policy.set(identity._physical_identity, Object.freeze({ ...p }));
        }
        const client = new Client({ ...ownerConfig, connectionTimeoutMillis: 5000, query_timeout: 10000,
            statement_timeout: 10000, lock_timeout: 10000, idle_in_transaction_session_timeout: 10000,
            keepAlive: true, keepAliveInitialDelayMillis: 1000 });
        // Handle connection errors throughout acquisition; never expose the driver message/URI.
        let failed = false, submitted = false;
        client.on("error", () => { failed = true; });
        client.on("end", () => { failed = true; });
        const key = createHash("sha256").update("xpell-business-store-owner-v1\0" + config._expected_store_id.toLowerCase()).digest().readBigInt64BE();
        const ns = (name: string) => pgNamespace(config._schema, name);
        let expiryClose: Promise<void> | undefined;
        const deadline = setTimeout(() => { failed = true; expiryClose = client.end().catch(() => {}); }, 15000);
        try {
            await client.connect();
            await client.query("SELECT set_config('search_path','pg_catalog',false),set_config('TimeZone','UTC',false),set_config('synchronous_commit','on',false)");
            const state = (await client.query(`SELECT current_user AS principal,current_user=session_user AS direct,current_database() AS database,current_setting('server_version_num') AS version,
                current_setting('server_encoding') AS encoding,current_setting('fsync') AS fsync,current_setting('full_page_writes') AS pages,
                current_setting('synchronous_commit') AS synchronous,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
                has_database_privilege(current_user,current_database(),'CREATE,TEMP') AS unsafe_database,
                has_schema_privilege(current_user,$1,'CREATE') AS unsafe_schema,
                pg_has_role(current_user,n.nspowner,'MEMBER') AS owner_member
                FROM pg_roles r JOIN pg_namespace n ON n.nspname=$1 WHERE r.rolname=current_user`, [config._schema])).rows[0];
            if (!state || state.principal !== decodeURIComponent(b.username) || !state.direct || state.database !== config._database || state.version !== "170012" || state.encoding !== "UTF8" ||
                state.fsync !== "on" || state.pages !== "on" || state.synchronous !== "on" ||
                ["rolsuper", "rolcreatedb", "rolcreaterole", "rolreplication", "rolbypassrls", "unsafe_database", "unsafe_schema", "owner_member"].some(k => state[k])) throw pgError("ROLE");
            const store = (await client.query(`SELECT store_id,schema_version,inventory_sha256 FROM ${ns("ep_store")} WHERE singleton=TRUE`)).rows;
            if (store.length !== 1 || store[0].store_id !== config._expected_store_id || store[0].schema_version !== config._expected_schema_version ||
                store[0].inventory_sha256 !== config._expected_inventory_sha256) throw pgError("STORE_IDENTITY");
            const migrations = (await client.query(`SELECT version,checksum FROM ${ns("ep_migrations")} ORDER BY version`)).rows;
            if (migrations.length !== config._expected_schema_version || migrations.some((m, i) => m.version !== i + 1 || m.checksum !== MIGRATION_CHECKSUMS[i + 1])) throw pgError("MIGRATION_MISMATCH");
            let incarnation:string|undefined,readOnly=false;
            if(config._expected_schema_version===4 || config._expected_schema_version===5) {
                const state=await recoveryState(client,config._schema,config._expected_store_id);incarnation=state.instance.incarnation;
                if(state.instance.lifecycle==="quarantined") {
                    if(options._restore_verification_only!==true||[...policy.values()].some(p=>p._unit_write||p._ordinary_write))throw denied();
                    await verifyQuarantineRoles(client,config,decodeURIComponent(a.username),decodeURIComponent(b.username));
                    readOnly=true;
                } else if(state.instance.lifecycle==="admitted") {
                    if(options._restore_verification_only||!options._restore_source)throw denied();
                    await verifyPostgreSQLTargetAdmission({_connection:config,_source_authority:options._restore_source});
                } else if(state.instance.lifecycle!=="active"||options._restore_verification_only||options._restore_source)throw denied();
            } else if(options._restore_verification_only||options._restore_source)throw denied();
            const priv = (await client.query(`SELECT a.attname,has_column_privilege(current_user,a.attrelid,a.attnum,'SELECT') AS readable,
                has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') AS writable FROM pg_attribute a
                WHERE a.attrelid=to_regclass($1) AND a.attnum>0 AND NOT a.attisdropped`, [ns("ep_fence")])).rows;
            if (priv.length !== 6 || priv.some(p => !p.readable || p.writable !== ["owner_id", "epoch", "lock_anchor"].includes(p.attname))) throw pgError("ROLE");
            const unsafe = (await client.query(`SELECT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE n.nspname=$1 AND c.relkind='r' AND
                (pg_has_role(current_user,c.relowner,'MEMBER') OR has_table_privilege(current_user,c.oid,'INSERT,DELETE,TRUNCATE,TRIGGER')
                OR has_any_column_privilege(current_user,c.oid,'INSERT')
                OR (c.relname<>'ep_fence' AND has_any_column_privilege(current_user,c.oid,'UPDATE')))) AS unsafe`, [config._schema])).rows[0];
            if (unsafe.unsafe) throw pgError("ROLE");
            if (!(await client.query("SELECT pg_try_advisory_lock($1::bigint) AS acquired", [key.toString()])).rows[0].acquired) throw pgError("OWNER_BUSY");
            await client.query("BEGIN");
            const row = (await client.query(`SELECT store_id,required,owner_id,epoch::text AS epoch FROM ${ns("ep_fence")} WHERE singleton=TRUE FOR UPDATE`)).rows;
            if (row.length !== 1 || row[0].store_id !== config._expected_store_id || row[0].required !== true ||
                !/^(0|[1-9]\d*)$/.test(row[0].epoch) || BigInt(row[0].epoch) >= 9223372036854775807n ||
                (row[0].epoch === "0") !== (row[0].owner_id === null)) throw pgError("STORE_IDENTITY");
            const owner = randomUUID(), epoch = (BigInt(row[0].epoch) + 1n).toString();
            const changed = await client.query(`UPDATE ${ns("ep_fence")} SET owner_id=$1,epoch=$2::bigint WHERE singleton=TRUE AND store_id=$3 AND epoch=$4::bigint`,
                [owner, epoch, config._expected_store_id, row[0].epoch]);
            if (changed.rowCount !== 1 || failed || host._is_closed()) throw denied();
            // The epoch update is still reversible. Check under the advisory lock
            // and row lock and roll back on any failed or incomplete observation.
            await verifyReadiness(client, host, policy, readOnly);
            if (failed || host._is_closed()) throw denied();
            submitted = true; await client.query("COMMIT");
            if (failed || host._is_closed()) throw denied();
            const acquired=new NativePostgreSQLOwner(client, host, policy, key, owner, epoch, [a.hostname,a.port || "5432",a.pathname],incarnation,readOnly);
            if(config._expected_schema_version===5 && options._restore_source)
                acquired.#predecessor=structuredClone(options._restore_source);
            return acquired;
        } catch (error) {
            if (!submitted) { try { await client.query("ROLLBACK"); } catch {} }
            await client.end().catch(() => {});
            throw sanitizedPGError(error, submitted);
        } finally { clearTimeout(deadline); await expiryClose; }
    }

    assertOwned() { if (this.frame._revoked || this.#host._is_closed() || this.#sessionClosed) throw denied(); }
    lockIdentity() {
        const key = BigInt.asUintN(64, this.#key);
        return [(key >> 32n).toString(), (key & 4294967295n).toString()];
    }
    backendPID() { return (this.#client as Client & { processID: number }).processID; }
    runtimeRole() { return decodeURIComponent(new URL(this.#host._runtime_connection_string).username); }
    async verifyQuarantine() {
        this.assertOwned();
        const c=this.#host._connection,state=await recoveryState(this.#client,c._schema,c._expected_store_id);
        if(state.instance.lifecycle==="quarantined")await verifyQuarantineRoles(this.#client,c,
            decodeURIComponent(new URL(this.#host._runtime_connection_string).username),(this.#client as any).connectionParameters.user);
    }
    matchesConnection(connection: PostgreSQLConnectionOptions) {
        const expected = this.#host._connection;
        const b = new URL(poolConfiguration(connection).connectionString!);
        if (this.#endpoint[0] !== b.hostname || this.#endpoint[1] !== (b.port || "5432") || this.#endpoint[2] !== b.pathname ||
            ["_database","_schema","_expected_store_id","_expected_schema_version","_expected_inventory_sha256","_tls"]
                .some(k => canonicalJSON((expected as any)[k]) !== canonicalJSON((connection as any)[k]))) throw denied();
    }
    trackJob(job: Promise<unknown>) {
        this.assertOwned(); this.#jobs.add(job);
        job.then(() => this.#jobs.delete(job), () => this.#jobs.delete(job));
    }
    check(runtime: object, identities: readonly EntityPhysicalIdentity[], writes: readonly string[] = [], binding = false) {
        this.assertOwned();
        if (this.#paused && !binding && writes.length > 0 || runtime !== this.#host._runtime || identities.some(i => !this.policies.has(i._physical_identity)) ||
            writes.some(name => !identities.some(i => i._logical_entity_id === name && this.policies.get(i._physical_identity)?._unit_write))) throw denied();
    }
    ordinary(identity: EntityPhysicalIdentity) {
        this.assertOwned();
        if (this.#paused || !this.policies.get(identity._physical_identity)?._ordinary_write) throw denied();
    }
    enter(write = true) { this.assertOwned(); if (this.#paused && write) throw denied(); this.#active++; return () => {
        if (--this.#active === 0) for (const resolve of [...this.#drained]) resolve();
    }; }
    finalCheck() { this.assertOwned(); if (this.#paused) throw denied(); }
    revoke() {
        if (this.frame._revoked) return;
        this.frame._revoked = true; this.#paused = true;
        for (const listener of this.#lost) { try { listener(); } catch {} }
        this.#lost.clear();
    }
    probe() {
        this.assertOwned();
        if (this.#probe) return this.#probe;
        this.#probe = (async () => {
            try {
                const c = this.#host._connection, unsigned = BigInt.asUintN(64, this.#key);
                const query = { text: `SELECT store_id,required,owner_id,epoch::text AS epoch,
                    EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND pid=pg_backend_pid()
                    AND classid=$1::oid AND objid=$2::oid AND objsubid=1 AND granted) AS locked
                    FROM ${pgNamespace(c._schema, "ep_fence")} WHERE singleton=TRUE`,
                    values: [(unsigned >> 32n).toString(), (unsigned & 4294967295n).toString()], query_timeout: 1000 };
                const row = (await this.#client.query(query)).rows;
                if (row.length !== 1 || !row[0].locked || row[0].required !== true || row[0].store_id !== this.frame._store_id ||
                    row[0].owner_id !== this.frame._owner_id || row[0].epoch !== this.frame._epoch) throw denied();
                this.assertOwned();
            } catch { this.revoke(); throw denied(); }
            finally { this.#probe = undefined; }
        })();
        return this.#probe;
    }
    async #drain() {
        if (!this.#active) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let resolve!: () => void;
        const done = new Promise<void>(r => { resolve = r; this.#drained.add(r); });
        try { await Promise.race([done, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(pgError("DRAIN_TIMEOUT")), 10000);
        })]); } finally { clearTimeout(timer); this.#drained.delete(resolve); }
    }
    async verifyReadiness() {
        await this.probe();
        await verifyReadiness(this.#client, this.#host, this.policies, !!this.frame._read_only);
        await this.probe();
    }
    async quiesce(): Promise<PostgreSQLWritePause> {
        this.assertOwned(); if (this.#paused) throw denied(); this.#paused = true; this.#pauseCount++;
        try {
            await this.#drain();
            await this.verifyReadiness();
        }
        catch (e) { this.revoke(); throw e; }
        const token = Object.freeze({}) as PostgreSQLWritePause; pauses.set(token, this); this.#pause = token; return token;
    }
    resume(token: PostgreSQLWritePause) {
        this.assertOwned(); if (!this.#paused || token !== this.#pause || pauses.get(token) !== this) throw denied();
        pauses.delete(token); this.#pause = undefined; this.#paused = false;
    }
    close() {
        if (this.#closing) return this.#closing;
        this.#closing = Promise.resolve().then(async () => { try { await this.#host._drain_close(); }
            finally { await this.closeSession(); } });
        this.revoke();
        return this.#closing;
    }
    async closeSession() {
        if (this.#sessionClosed) return; this.#sessionClosed = true; this.revoke();
        await Promise.allSettled([...this.#jobs]);
        await this.#client.end().catch(() => {});
    }
}

export function resolvePostgreSQLOwner(context: EntityLocalUnitOwnerContext | undefined, runtime: object,
    identities: readonly EntityPhysicalIdentity[], writes: readonly string[] = [], binding = false) {
    if (!context) return undefined;
    const owner = contexts.get(context);
    if (!owner) throw denied();
    owner.check(runtime, identities, writes, binding); return owner;
}
export function assertPostgreSQLPause(token: PostgreSQLWritePause, owner: PostgreSQLStoreOwner, connection?: PostgreSQLConnectionOptions) {
    const state = pauses.get(token);
    if (!state || state.handle !== owner) throw denied();
    state.assertOwned();
    if (connection) state.matchesConnection(connection);
    return state;
}
/** Native capability check only; never issues authority from an object shape. */
export function assertPostgreSQLStoreOwner(owner: PostgreSQLStoreOwner) {
    const state=owner && contexts.get(owner._context);
    if(!state || state.handle!==owner)throw denied();state.assertOwned();
}
