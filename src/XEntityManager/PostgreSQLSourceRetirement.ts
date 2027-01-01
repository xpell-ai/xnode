import { physicalEndpoint, physicalTarget, recoveryState, RECOVERY_TABLES, RECOVERY_FUNCTIONS, uuid } from "./PostgreSQLRecovery.js";
import { randomUUID, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { checkServerIdentity, TLSSocket } from "node:tls";
import { Client } from "pg";
import { pgNamespace, poolConfiguration, safeIdentifier, sanitizedPGError, type PostgreSQLConnectionOptions } from "./PostgreSQLRuntime.js";
import { canonicalJSON, digest, pgError, quote } from "./PostgreSQLValues.js";
import { MIGRATION_CHECKSUMS } from "./PostgreSQLSchema.js";
import { assertPostgreSQLPause, type PostgreSQLStoreOwner, type PostgreSQLWritePause } from "./PostgreSQLOwnership.js";

/** Authenticated backup provenance, not an ownership capability or serialized proof. */
export type PostgreSQLSourceAnchor = Readonly<{
    _endpoint: string; _database_oid: string; _schema_oid: string;
    _store_id: string; _inventory_sha256: string; _owner_id: string; _epoch: string; _incarnation?:string;
}>;
declare const retirementBrand: unique symbol;
export type PostgreSQLRetirementProof = Readonly<{ [retirementBrand]: true }>;
export type PostgreSQLSourceAuthority = { _connection: PostgreSQLConnectionOptions; _runtime_role: string; _owner_role: string };
type Authority = PostgreSQLSourceAuthority;
export type PostgreSQLRestoreOrigin={_source:PostgreSQLSourceAnchor;_backup_id:string;_archive_sha256:string};
type Verification = Authority & { _source: PostgreSQLSourceAnchor };
const proofs = new WeakMap<object, Verification>();
declare const admissionBrand:unique symbol;
export type PostgreSQLTargetAdmission=Readonly<{[admissionBrand]:true}>;
type TargetVerification={_connection:PostgreSQLConnectionOptions;_source_authority:PostgreSQLSourceAuthority};
const admissions=new WeakMap<object,TargetVerification & {_target:Awaited<ReturnType<typeof physicalTarget>>;_runtime_role:string}>();
const denied = () => pgError("SOURCE_RETIREMENT");
const ns = (c: PostgreSQLConnectionOptions, name: string) => pgNamespace(c._schema, name);

const endpoint = physicalEndpoint;
function anchor(a: PostgreSQLSourceAnchor) {
    if (!a || ! ["_database_oid,_endpoint,_epoch,_inventory_sha256,_owner_id,_schema_oid,_store_id","_database_oid,_endpoint,_epoch,_incarnation,_inventory_sha256,_owner_id,_schema_oid,_store_id"].includes(Object.keys(a).sort().join()) ||
        !/^[1-9]\d*$/.test(a._epoch) || BigInt(a._epoch) >= 9223372036854775807n ||
        !/^[1-9]\d*$/.test(a._database_oid) || !/^[1-9]\d*$/.test(a._schema_oid) ||
        !/^[a-f0-9]{64}$/.test(a._inventory_sha256) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(a._store_id) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(a._owner_id) ||
        (a._incarnation!==undefined&&!uuid(a._incarnation)) || typeof a._endpoint !== "string") throw denied();
}
function restoreOrigin(value: unknown): PostgreSQLRestoreOrigin {
    const origin=value as PostgreSQLRestoreOrigin;
    if(!origin||Object.keys(origin).sort().join()!=="_archive_sha256,_backup_id,_source"||
        !uuid(origin._backup_id)||!/^[a-f0-9]{64}$/.test(origin._archive_sha256)||!origin._source?._incarnation)throw pgError("RESTORE_ADMISSION");
    anchor(origin._source);
    return origin;
}
async function connect(c: PostgreSQLConnectionOptions) {
    if (![3,4,5].includes(c._expected_schema_version??1)) throw denied();
    const config = poolConfiguration(c);
    const client = new Client({ ...config, connectionTimeoutMillis: 5000, query_timeout: 10000,
        statement_timeout: 10000, lock_timeout: 10000, idle_in_transaction_session_timeout: 10000 });
    client.on("error", () => {});
    let connected = false;
    try {
        await client.connect();
        connected = true;
        await client.query("SELECT set_config('search_path','pg_catalog',false),set_config('synchronous_commit','on',false)");
        return { client, config, endpoint: endpoint(c, config) };
    } catch {
        // The pinned driver's connect() can reject synchronously when native
        // network policy denies Socket.connect. Never send a Terminate packet
        // through that unopened socket: it can emit an unhandled cleanup error.
        const stream = client.connection.stream;
        stream?.on("error", () => {}); stream?.destroy();
        if (connected) await client.end().catch(() => {});
        else {
            // A synchronous connect denial precedes the driver's end listeners.
            // Its end promise cannot complete; clear the pinned connect timer,
            // close the socket, mark ending through the public API and reject.
            clearTimeout((client as any).connectionTimeoutHandle);
            void client.end().catch(() => {});
        }
        throw denied();
    }
}
/** Reconstruct the historical endpoint only from the original pinned leaf and a live, verified same-key peer. */
function historicalEndpoint(c: PostgreSQLConnectionOptions, { client, config }: Awaited<ReturnType<typeof connect>>) {
    if (c._expected_schema_version !== 4 || !c._tls._previous_ca_file) return undefined;
    const socket = client.connection.stream;
    if (!(socket instanceof TLSSocket) || !socket.authorized) return undefined;
    try {
        const ca = readFileSync(c._tls._previous_ca_file, "utf8");
        if (!/^\s*-----BEGIN CERTIFICATE-----[\w+/=\s]+-----END CERTIFICATE-----\s*$/.test(ca)) return undefined;
        const original = new X509Certificate(ca), peer = socket.getPeerX509Certificate();
        if (!peer || original.subject !== original.issuer || !original.verify(original.publicKey) ||
            checkServerIdentity(client.host, original.toLegacyObject()) ||
            checkServerIdentity(client.host, peer.toLegacyObject())) return undefined;
        const spki = { type: "spki", format: "der" } as const;
        if (!original.publicKey.export(spki).equals(peer.publicKey.export(spki))) return undefined;
        return endpoint(c, { ...config, ssl: { rejectUnauthorized: true, ca } });
    } catch {
        return undefined;
    }
}
async function identity(client: Client, c: PostgreSQLConnectionOptions, observedEndpoint: string): Promise<PostgreSQLSourceAnchor> {
    const r = (await client.query(`SELECT d.oid::text AS db,n.oid::text AS schema,
        current_setting('server_version_num') AS version,current_setting('fsync') AS fsync,
        current_setting('full_page_writes') AS pages,current_setting('synchronous_commit') AS sync,
        s.store_id,s.schema_version,s.inventory_sha256,f.required,f.owner_id,f.epoch::text AS epoch
        FROM pg_database d JOIN pg_namespace n ON n.nspname=$1
        CROSS JOIN ${ns(c,"ep_store")} s CROSS JOIN ${ns(c,"ep_fence")} f
        WHERE d.datname=current_database() AND s.singleton AND f.singleton AND f.store_id=s.store_id`, [c._schema])).rows;
    if (r.length !== 1 || r[0].version !== "170012" || [r[0].fsync,r[0].pages,r[0].sync].some(v => v !== "on") ||
        r[0].store_id !== c._expected_store_id || r[0].schema_version !== c._expected_schema_version || r[0].required !== true ||
        r[0].inventory_sha256 !== c._expected_inventory_sha256) throw denied();
    const ledger = (await client.query(`SELECT version,checksum FROM ${ns(c,"ep_migrations")} ORDER BY version`)).rows;
    if (ledger.length !== c._expected_schema_version || ledger.some((m,i) => m.version !== i+1 || m.checksum !== MIGRATION_CHECKSUMS[i+1])) throw denied();
    return { _endpoint:observedEndpoint,_database_oid:r[0].db,_schema_oid:r[0].schema,
        _store_id:r[0].store_id,_inventory_sha256:r[0].inventory_sha256,_owner_id:r[0].owner_id,_epoch:r[0].epoch, ...((c._expected_schema_version??0)>=4?{_incarnation:(await recoveryState(client,c._schema,c._expected_store_id)).instance.incarnation}:{}) };
}
async function authorities(client: Client, o: Authority, retired: boolean) {
    safeIdentifier(o._runtime_role); safeIdentifier(o._owner_role);
    if (o._runtime_role === o._owner_role) throw denied();
    const roles = (await client.query(`SELECT r.oid,r.rolname,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
        EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS member,
        has_database_privilege(r.oid,current_database(),'CREATE,TEMP') AS dbcreate,
        has_schema_privilege(r.oid,$3,'CREATE') AS ddl
        FROM pg_roles r WHERE r.rolname IN ($1,$2)`, [o._runtime_role,o._owner_role,o._connection._schema])).rows;
    if (roles.length !== 2 || roles.some(r => [r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,r.member,r.dbcreate,r.ddl].some(Boolean))) throw denied();
    const relations = (await client.query(`SELECT c.oid,c.relname,c.relowner,c.relkind,c.relpersistence,
        pg_has_role(current_user,c.relowner,'MEMBER') AS maintained FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind IN ('r','p','f','v','m','S') ORDER BY c.relname`, [o._connection._schema])).rows;
    const business = (await client.query(`SELECT table_name FROM ${ns(o._connection,"ep_entities")} ORDER BY table_name`)).rows.map(r => r.table_name);
    const expected = [...business];
    expected.push("ep_store","ep_entities","ep_migrations","ep_fence",...((o._connection._expected_schema_version??0)>=4?RECOVERY_TABLES:[]),...(o._connection._expected_schema_version===5?["ep_change"]:[])); expected.sort();
    if (canonicalJSON(relations.map(r => r.relname).sort()) !== canonicalJSON(expected) ||
        relations.some(r => r.relkind !== "r" || r.relpersistence !== "p")) throw denied();
    const administrator = (await client.query(`SELECT r.oid,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
        EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS member,
        d.datdba=r.oid AS dbowner FROM pg_roles r CROSS JOIN pg_database d
        WHERE r.oid=d.datdba AND d.datname=current_database()`)).rows[0];
    if (!administrator?.dbowner || [administrator.rolsuper,administrator.rolcreatedb,administrator.rolcreaterole,
        administrator.rolreplication,administrator.rolbypassrls,administrator.member].some(Boolean) ||
        relations.some(r=>r.relowner!==administrator.oid)) throw denied();
    const caller=(await client.query(`SELECT r.oid,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
        EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS member,
        has_database_privilege(current_user,current_database(),'CREATE,TEMP') AS dbcreate,
        has_schema_privilege(current_user,$1,'CREATE') AS ddl FROM pg_roles r WHERE rolname=current_user`,[o._connection._schema])).rows[0];
    if(caller.oid!==administrator.oid) {
        if(!retired||(o._connection._expected_schema_version??0)<4||[caller.rolsuper,caller.rolcreatedb,caller.rolcreaterole,caller.rolreplication,caller.rolbypassrls,caller.member,caller.dbcreate,caller.ddl].some(Boolean))throw denied();
        for(const table of relations)if((await client.query(`SELECT has_table_privilege(current_user,$1::oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') OR has_any_column_privilege(current_user,$1::oid,'INSERT,UPDATE,REFERENCES') AS unsafe`,[table.oid])).rows[0].unsafe)throw denied();
    }
    const functions=(await client.query(`SELECT p.proname,p.proowner,p.prosecdef FROM pg_proc p
        JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1`,[o._connection._schema])).rows;
    const expectedFunctions=business
        .flatMap(name=>["g_","u_"].map(prefix=>prefix+digest(name).slice(0,48))).concat((o._connection._expected_schema_version??0)>=4?[...RECOVERY_FUNCTIONS]:[]).sort();
    if(canonicalJSON(functions.map(f=>f.proname).sort())!==canonicalJSON(expectedFunctions)||
        functions.some(f=>f.proowner!==administrator.oid||f.prosecdef))throw denied();
    // Unknown writers, grant options and role inheritance are not silently repaired.
    const grants = (await client.query(`SELECT c.relowner,g.grantee,g.privilege_type,g.is_grantable FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) g
        WHERE n.nspname=$1 AND c.relkind='r'
        UNION ALL SELECT c.relowner,g.grantee,g.privilege_type,g.is_grantable FROM pg_class c
        JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
        CROSS JOIN LATERAL aclexplode(a.attacl) g WHERE n.nspname=$1`, [o._connection._schema])).rows;
    const qualified = new Set(roles.map(r => r.oid));
    for (const g of grants) if (["INSERT","UPDATE","DELETE","TRUNCATE","TRIGGER","REFERENCES"].includes(g.privilege_type) &&
        g.grantee !== g.relowner && (!qualified.has(g.grantee) || g.is_grantable)) throw denied();
    if (retired) for (const r of roles) for (const table of relations) {
        const p = (await client.query(`SELECT has_table_privilege($1::oid,$2::oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
            OR has_any_column_privilege($1::oid,$2::oid,'INSERT,UPDATE,REFERENCES') AS writable`, [r.oid,table.oid])).rows[0];
        if (p.writable || table.relowner === r.oid) throw denied();
    }
    return relations;
}
/** Capture only while the genuine source owner is paused. Put this in the authenticated backup manifest. */
export async function inspectPostgreSQLSource(options: { _connection:PostgreSQLConnectionOptions; _owner:PostgreSQLStoreOwner; _pause:PostgreSQLWritePause }) {
    assertPostgreSQLPause(options._pause,options._owner,options._connection);
    const connection = await connect(options._connection);
    const { client } = connection;
    try {
        const source = await identity(client,options._connection,connection.endpoint); anchor(source);
        const ownership = options._owner._ownership;
        if (ownership._mode !== "epoch-v1" || source._owner_id !== ownership._owner_id || source._epoch !== ownership._epoch) throw denied();
        await options._owner.probe(); assertPostgreSQLPause(options._pause,options._owner);
        return Object.freeze(source);
    } catch { throw denied(); } finally { await client.end().catch(() => {}); }
}
async function verifyRetiredSource(connection: Awaited<ReturnType<typeof connect>>, options: Verification) {
    const { client } = connection, before = options._source;
    anchor(before);
    try {
        const source = await identity(client, options._connection, connection.endpoint);
        const comparable = { ...source, _owner_id: before._owner_id, _epoch: before._epoch };
        if (source._endpoint !== before._endpoint && historicalEndpoint(options._connection, connection) === before._endpoint) {
            comparable._endpoint = before._endpoint;
        }
        if (canonicalJSON(comparable) !== canonicalJSON(before) || source._owner_id === before._owner_id ||
            source._epoch !== (BigInt(before._epoch) + 1n).toString()) throw denied();
        await authorities(client, options, true);
        if ((options._connection._expected_schema_version??0)>=4) {
            const state = await recoveryState(client, options._connection._schema, options._connection._expected_store_id);
            const approved = restoreOrigin(JSON.parse(state.admission.source_anchor));
            if (state.instance.lifecycle !== "retired" || state.admission.source_anchor !== canonicalJSON(approved) ||
                canonicalJSON(approved._source) !== canonicalJSON(before) || state.admission.retirement_epoch !== source._epoch) throw denied();
            return state;
        }
    } catch { throw denied(); }
}
/** Independent positive database verification; an outage never creates proof. */
export async function verifyPostgreSQLSourceRetirement(options: Verification): Promise<PostgreSQLRetirementProof> {
    anchor(options._source);
    const connection = await connect(options._connection);
    const { client } = connection;
    try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await verifyRetiredSource(connection, options);
        await client.query("COMMIT");
        const proof = Object.freeze({}) as PostgreSQLRetirementProof;
        proofs.set(proof, {...options, _connection: structuredClone(options._connection), _source: structuredClone(options._source)});
        return proof;
    } catch { throw denied(); } finally { await client.end().catch(() => {}); }
}
/** Revalidate a genuine proof immediately before restored-store admission. No proof deserialization. */
export async function assertPostgreSQLSourceRetired(proof: PostgreSQLRetirementProof, source: PostgreSQLSourceAnchor) {
    const saved = proofs.get(proof);
    if (!saved || canonicalJSON(saved._source) !== canonicalJSON(source)) throw denied();
    await verifyPostgreSQLSourceRetirement(saved);
}
/** Explicit native maintenance only. No re-admission/regrant operation is provided. */
export async function retirePostgreSQLSource(options: Verification & {
    _owner:PostgreSQLStoreOwner; _pause:PostgreSQLWritePause; _authorize_source_retirement:true;
    /** Required for v4 and v5: provenance of the authenticated backup qualified for retirement. */
    _origin?:PostgreSQLRestoreOrigin
}): Promise<PostgreSQLRetirementProof> {
    if (options._authorize_source_retirement !== true) throw denied();
    anchor(options._source);
    const approved=(options._connection._expected_schema_version??0)>=4?structuredClone(restoreOrigin(options._origin)):undefined;
    if(approved&&canonicalJSON(approved._source)!==canonicalJSON(options._source))throw denied();
    const state = assertPostgreSQLPause(options._pause,options._owner,options._connection);
    const ownership = options._owner._ownership;
    if (ownership._mode !== "epoch-v1" || ownership._owner_id !== options._source._owner_id || ownership._epoch !== options._source._epoch) throw denied();
    await options._owner.probe();
    const connection = await connect(options._connection);
    const { client } = connection;
    let submitted = false;
    try {
        await client.query("BEGIN");
        // The genuine owner retains its advisory session. This exclusive fence-row
        // barrier waits for every preceding qualified write transaction to finish.
        await client.query(`SELECT singleton FROM ${ns(options._connection,"ep_fence")} WHERE singleton FOR UPDATE`);
        if (canonicalJSON(await identity(client,options._connection,connection.endpoint)) !== canonicalJSON(options._source)) throw denied();
        if(options._connection._expected_schema_version===5) {
            const {requireCurrentDump}=await import("./PostgreSQLNativeBackup.js");
            await state.verifyPredecessor();
            await requireCurrentDump(client,options._connection,options._owner,approved!._archive_sha256);
        }
        const tables = await authorities(client,options,false);
        await options._owner.probe(); assertPostgreSQLPause(options._pause,options._owner);
        const changed = await client.query(`UPDATE ${ns(options._connection,"ep_fence")} SET owner_id=$1,epoch=epoch+1
            WHERE singleton AND owner_id=$2 AND epoch=$3::bigint`, [randomUUID(),options._source._owner_id,options._source._epoch]);
        if (changed.rowCount !== 1) throw denied();
        if((options._connection._expected_schema_version??0)>=4) {
            const state=await recoveryState(client,options._connection._schema,options._connection._expected_store_id);
            if(state.instance.lifecycle!=="active" &&
                !(options._connection._expected_schema_version===5 && state.instance.lifecycle==="admitted" && state.origin))throw denied();
            // The immutable v4 JSON slot binds retirement to this exact backup,
            // not merely an owner/epoch shared by older snapshots. No DDL change.
            await client.query(`UPDATE ${ns(options._connection,"ep_restore_admission")} SET source_anchor=$1,retirement_epoch=$2::bigint WHERE singleton`,[canonicalJSON(approved),(BigInt(options._source._epoch)+1n).toString()]);
            await client.query(`UPDATE ${ns(options._connection,"ep_store_instance")} SET lifecycle='retired' WHERE singleton`);
        }
        for (const table of tables) for (const role of [options._runtime_role,options._owner_role]) {
            const relation = ns(options._connection,table.relname);
            await client.query(`REVOKE INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES ON ${relation} FROM ${quote(role)}`);
            const columns = (await client.query("SELECT attname FROM pg_attribute WHERE attrelid=$1 AND attnum>0 AND NOT attisdropped", [table.oid])).rows;
            for (const p of ["INSERT","UPDATE","REFERENCES"]) await client.query(`REVOKE ${p} (${columns.map(c => quote(c.attname)).join(",")}) ON ${relation} FROM ${quote(role)}`);
        }
        await authorities(client,options,true);
        assertPostgreSQLPause(options._pause,options._owner);
        submitted = true; await client.query("COMMIT"); state.revoke();
    } catch(error) {
        if (!submitted) { try { await client.query("ROLLBACK"); } catch {} }
        else state.revoke();
        throw sanitizedPGError(error,submitted);
    } finally { await client.end().catch(() => {}); }
    return verifyPostgreSQLSourceRetirement(options);
}

async function observedRestore(c:PostgreSQLConnectionOptions, verifyHistory = false) {
    if((c._expected_schema_version??0)<4)throw pgError("RESTORE_ADMISSION");
    const connection = await connect(c);
    const { client } = connection;
    try {
        await identity(client, c, connection.endpoint);
        const state=await recoveryState(client,c._schema,c._expected_store_id),origin=restoreOrigin(state.origin);
        if(!["quarantined","admitted"].includes(state.instance.lifecycle))throw pgError("RESTORE_ADMISSION");
        return {target:await physicalTarget(client,c,connection.endpoint),origin,lifecycle:state.instance.lifecycle,
            historicalEndpoint:verifyHistory ? historicalEndpoint(c,connection) : undefined, runtimeRole:client.user!};
    } finally {await client.end().catch(()=>{});}
}

/** Fresh positive canonical-source selection verification. This operation never selects. */
export async function verifyPostgreSQLTargetAdmission(options:TargetVerification):Promise<PostgreSQLTargetAdmission> {
    const observed=await observedRestore(options._connection,true),authority=options._source_authority;
    if(options._connection._expected_schema_version!==authority._connection._expected_schema_version)throw denied();
    const connection = await connect(authority._connection);
    const { client } = connection;
    try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const state = await verifyRetiredSource(connection, {...authority, _source: observed.origin._source});
        // Restart verification cannot inherit nomination/maintenance authority
        // or unnecessarily read business records through backup/runtime roles.
        const unsafe=(await client.query(`SELECT has_database_privilege(current_user,current_database(),'CREATE,TEMP') OR
            EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname=$1 AND c.relkind='r' AND c.relname NOT IN ('ep_store','ep_entities','ep_migrations','ep_fence','ep_store_instance','ep_restore_admission')
            AND has_table_privilege(current_user,c.oid,'SELECT')) AS unsafe`,[authority._connection._schema])).rows[0];
        if(unsafe.unsafe)throw pgError("ROLE");
        const selected = state?.admission.selected_target;
        const matchesTarget = selected === canonicalJSON(observed.target) || (observed.historicalEndpoint !== undefined &&
            selected === canonicalJSON({...observed.target, _endpoint: observed.historicalEndpoint}));
        if (!state || !matchesTarget || state.admission.source_anchor !== canonicalJSON(observed.origin) ||
            state.admission.selection_provenance !== canonicalJSON(observed.origin)) throw pgError("RESTORE_ADMISSION");
        await client.query("COMMIT");
        const proof=Object.freeze({}) as PostgreSQLTargetAdmission;
        admissions.set(proof,{_connection:structuredClone(options._connection),_source_authority:structuredClone(authority),_target:observed.target,
            _runtime_role:observed.runtimeRole});
        return proof;
    } finally {await client.end().catch(()=>{});}
}

/** Provider/maintenance-only capability check. Not a serialized/caller-issued assertion. */
export async function assertNativeTargetAdmission(proof:object,c:PostgreSQLConnectionOptions,runtimeRole?:string) {
    const state=admissions.get(proof);
    if(!state||state._connection._expected_schema_version!==c._expected_schema_version||endpoint(state._connection)!==endpoint(c)||state._connection._expected_store_id!==c._expected_store_id||
        state._connection._expected_inventory_sha256!==c._expected_inventory_sha256)throw pgError("RESTORE_ADMISSION");
    if(runtimeRole!==undefined&&state._runtime_role!==runtimeRole)throw pgError("ROLE");
    const observed=await observedRestore(c);
    if(canonicalJSON(observed.target)!==canonicalJSON(state._target))throw pgError("RESTORE_ADMISSION");
    await verifyPostgreSQLTargetAdmission({...state,_connection:c});
}

/** Explicit maintenance nomination only. One source row, exact target, no expiry or replacement. */
export async function selectPostgreSQLRestoreTarget(options:Verification & {
    _target_connection:PostgreSQLConnectionOptions;_target_owner:PostgreSQLStoreOwner;_target_pause:PostgreSQLWritePause;
    _verification_authority:PostgreSQLSourceAuthority;_authorize_target_selection:true
}):Promise<PostgreSQLTargetAdmission> {
    if(options._authorize_target_selection!==true||(options._connection._expected_schema_version??0)<4 ||
        options._target_connection._expected_schema_version!==options._connection._expected_schema_version)throw pgError("RESTORE_AUTHORITY");
    const targetState=assertPostgreSQLPause(options._target_pause,options._target_owner,options._target_connection);
    if(decodeURIComponent(new URL(poolConfiguration(options._target_connection).connectionString!).username)!==targetState.runtimeRole())throw pgError("ROLE");
    await targetState.verifyQuarantine();
    const observed=await observedRestore(options._target_connection);
    if(canonicalJSON(observed.origin._source)!==canonicalJSON(options._source))throw pgError("RESTORE_ADMISSION");
    await verifyPostgreSQLSourceRetirement(options);
    const connection = await connect(options._connection);
    const { client } = connection;
    let submitted=false;
    try {
        await client.query("BEGIN");
        await client.query(`SELECT singleton FROM ${ns(options._connection,"ep_restore_admission")} WHERE singleton FOR UPDATE`);
        const state=await recoveryState(client,options._connection._schema,options._connection._expected_store_id);
        await authorities(client,options,false); // Selection must be the maintenance owner, never the verifier.
        const source=await identity(client,options._connection,connection.endpoint);
        if(state.instance.lifecycle!=="retired"||state.admission.source_anchor!==canonicalJSON(observed.origin)||source._epoch!==(BigInt(options._source._epoch)+1n).toString()||
            canonicalJSON({...source,_owner_id:options._source._owner_id,_epoch:options._source._epoch})!==canonicalJSON(options._source))throw denied();
        const target=canonicalJSON(observed.target),provenance=canonicalJSON(observed.origin);
        if(state.admission.selected_target!==null) {
            if(state.admission.selected_target!==target||state.admission.selection_provenance!==provenance)throw pgError("RESTORE_TARGET_SELECTED");
        } else await client.query(`UPDATE ${ns(options._connection,"ep_restore_admission")} SET selected_target=$1,selection_provenance=$2 WHERE singleton AND selected_target IS NULL`,[target,provenance]);
        await options._target_owner.probe();assertPostgreSQLPause(options._target_pause,options._target_owner);
        await targetState.verifyQuarantine();
        if(canonicalJSON((await observedRestore(options._target_connection)).target)!==target)throw pgError("RESTORE_ADMISSION");
        submitted=true;await client.query("COMMIT");
    } catch(error) {if(!submitted)try{await client.query("ROLLBACK");}catch{}throw sanitizedPGError(error,submitted);}
    finally {await client.end().catch(()=>{});}
    return verifyPostgreSQLTargetAdmission({_connection:options._target_connection,_source_authority:options._verification_authority});
}
