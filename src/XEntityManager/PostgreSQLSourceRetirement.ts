import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { pgNamespace, poolConfiguration, safeIdentifier, sanitizedPGError, type PostgreSQLConnectionOptions } from "./PostgreSQLRuntime.js";
import { canonicalJSON, digest, pgError, quote } from "./PostgreSQLValues.js";
import { MIGRATION_CHECKSUMS } from "./PostgreSQLSchema.js";
import { assertPostgreSQLPause, type PostgreSQLStoreOwner, type PostgreSQLWritePause } from "./PostgreSQLOwnership.js";

/** Authenticated backup provenance, not an ownership capability or serialized proof. */
export type PostgreSQLSourceAnchor = Readonly<{
    _endpoint: string; _database_oid: string; _schema_oid: string;
    _store_id: string; _inventory_sha256: string; _owner_id: string; _epoch: string;
}>;
declare const retirementBrand: unique symbol;
export type PostgreSQLRetirementProof = Readonly<{ [retirementBrand]: true }>;
type Authority = { _connection: PostgreSQLConnectionOptions; _runtime_role: string; _owner_role: string };
type Verification = Authority & { _source: PostgreSQLSourceAnchor };
const proofs = new WeakMap<object, Verification>();
const denied = () => pgError("SOURCE_RETIREMENT");
const ns = (c: PostgreSQLConnectionOptions, name: string) => pgNamespace(c._schema, name);

function endpoint(c: PostgreSQLConnectionOptions) {
    const config = poolConfiguration(c), url = new URL(config.connectionString!);
    return canonicalJSON([url.hostname, url.port || "5432", c._database, c._schema,
        c._tls._mode, digest(canonicalJSON(config.ssl))]);
}
function anchor(a: PostgreSQLSourceAnchor) {
    if (!a || Object.keys(a).sort().join() !== "_database_oid,_endpoint,_epoch,_inventory_sha256,_owner_id,_schema_oid,_store_id" ||
        !/^[1-9]\d*$/.test(a._epoch) || BigInt(a._epoch) >= 9223372036854775807n ||
        !/^[1-9]\d*$/.test(a._database_oid) || !/^[1-9]\d*$/.test(a._schema_oid) ||
        !/^[a-f0-9]{64}$/.test(a._inventory_sha256) ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(a._store_id) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(a._owner_id) ||
        typeof a._endpoint !== "string") throw denied();
}
async function connect(c: PostgreSQLConnectionOptions) {
    if (c._expected_schema_version !== 3) throw denied();
    const client = new Client({ ...poolConfiguration(c), connectionTimeoutMillis: 5000, query_timeout: 10000,
        statement_timeout: 10000, lock_timeout: 10000, idle_in_transaction_session_timeout: 10000 });
    client.on("error", () => {});
    let connected = false;
    try {
        await client.connect();
        connected = true;
        await client.query("SELECT set_config('search_path','pg_catalog',false),set_config('synchronous_commit','on',false)");
        return client;
    } catch {
        // The pinned driver's connect() can reject synchronously when native
        // network policy denies Socket.connect. Never send a Terminate packet
        // through that unopened socket: it can emit an unhandled cleanup error.
        const stream = (client as any).connection?.stream;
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
async function identity(client: Client, c: PostgreSQLConnectionOptions): Promise<PostgreSQLSourceAnchor> {
    const r = (await client.query(`SELECT d.oid::text AS db,n.oid::text AS schema,
        current_setting('server_version_num') AS version,current_setting('fsync') AS fsync,
        current_setting('full_page_writes') AS pages,current_setting('synchronous_commit') AS sync,
        s.store_id,s.schema_version,s.inventory_sha256,f.required,f.owner_id,f.epoch::text AS epoch
        FROM pg_database d JOIN pg_namespace n ON n.nspname=$1
        CROSS JOIN ${ns(c,"ep_store")} s CROSS JOIN ${ns(c,"ep_fence")} f
        WHERE d.datname=current_database() AND s.singleton AND f.singleton AND f.store_id=s.store_id`, [c._schema])).rows;
    if (r.length !== 1 || r[0].version !== "170012" || [r[0].fsync,r[0].pages,r[0].sync].some(v => v !== "on") ||
        r[0].store_id !== c._expected_store_id || r[0].schema_version !== 3 || r[0].required !== true ||
        r[0].inventory_sha256 !== c._expected_inventory_sha256) throw denied();
    const ledger = (await client.query(`SELECT version,checksum FROM ${ns(c,"ep_migrations")} ORDER BY version`)).rows;
    if (ledger.length !== 3 || ledger.some((m,i) => m.version !== i+1 || m.checksum !== MIGRATION_CHECKSUMS[i+1])) throw denied();
    return { _endpoint:endpoint(c),_database_oid:r[0].db,_schema_oid:r[0].schema,
        _store_id:r[0].store_id,_inventory_sha256:r[0].inventory_sha256,_owner_id:r[0].owner_id,_epoch:r[0].epoch };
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
    const expected = (await client.query(`SELECT table_name FROM ${ns(o._connection,"ep_entities")} ORDER BY table_name`)).rows.map(r => r.table_name);
    expected.push("ep_store","ep_entities","ep_migrations","ep_fence"); expected.sort();
    if (canonicalJSON(relations.map(r => r.relname)) !== canonicalJSON(expected) ||
        relations.some(r => !r.maintained || r.relkind !== "r" || r.relpersistence !== "p")) throw denied();
    const administrator = (await client.query(`SELECT r.oid,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
        EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS member,
        d.datdba=r.oid AS dbowner FROM pg_roles r CROSS JOIN pg_database d
        WHERE r.rolname=current_user AND d.datname=current_database()`)).rows[0];
    if (!administrator?.dbowner || [administrator.rolsuper,administrator.rolcreatedb,administrator.rolcreaterole,
        administrator.rolreplication,administrator.rolbypassrls,administrator.member].some(Boolean) ||
        relations.some(r=>r.relowner!==administrator.oid)) throw denied();
    const functions=(await client.query(`SELECT p.proname,p.proowner,p.prosecdef FROM pg_proc p
        JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1`,[o._connection._schema])).rows;
    const expectedFunctions=expected.filter(name=>name.startsWith("ep_")&&!['ep_store','ep_entities','ep_migrations','ep_fence'].includes(name))
        .flatMap(name=>["g_","u_"].map(prefix=>prefix+digest(name).slice(0,48))).sort();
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
    const client = await connect(options._connection);
    try {
        const source = await identity(client,options._connection); anchor(source);
        const ownership = options._owner._ownership;
        if (ownership._mode !== "epoch-v1" || source._owner_id !== ownership._owner_id || source._epoch !== ownership._epoch) throw denied();
        await options._owner.probe(); assertPostgreSQLPause(options._pause,options._owner);
        return Object.freeze(source);
    } catch { throw denied(); } finally { await client.end().catch(() => {}); }
}
/** Independent positive database verification; an outage never creates proof. */
export async function verifyPostgreSQLSourceRetirement(options: Verification): Promise<PostgreSQLRetirementProof> {
    anchor(options._source);
    const client = await connect(options._connection);
    try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const source = await identity(client,options._connection), before = options._source;
        if (canonicalJSON({...source,_owner_id:before._owner_id,_epoch:before._epoch}) !== canonicalJSON(before) ||
            source._owner_id === before._owner_id || source._epoch !== (BigInt(before._epoch)+1n).toString()) throw denied();
        await authorities(client,options,true);
        await client.query("COMMIT");
        const proof = Object.freeze({}) as PostgreSQLRetirementProof;
        proofs.set(proof,{...options,_connection:structuredClone(options._connection),_source:structuredClone(before)});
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
    _owner:PostgreSQLStoreOwner; _pause:PostgreSQLWritePause; _authorize_source_retirement:true
}): Promise<PostgreSQLRetirementProof> {
    if (options._authorize_source_retirement !== true) throw denied();
    anchor(options._source);
    const state = assertPostgreSQLPause(options._pause,options._owner,options._connection);
    const ownership = options._owner._ownership;
    if (ownership._mode !== "epoch-v1" || ownership._owner_id !== options._source._owner_id || ownership._epoch !== options._source._epoch) throw denied();
    await options._owner.probe();
    const client = await connect(options._connection);
    let submitted = false;
    try {
        await client.query("BEGIN");
        // The genuine owner retains its advisory session. This exclusive fence-row
        // barrier waits for every preceding qualified write transaction to finish.
        await client.query(`SELECT singleton FROM ${ns(options._connection,"ep_fence")} WHERE singleton FOR UPDATE`);
        if (canonicalJSON(await identity(client,options._connection)) !== canonicalJSON(options._source)) throw denied();
        const tables = await authorities(client,options,false);
        await options._owner.probe(); assertPostgreSQLPause(options._pause,options._owner);
        const changed = await client.query(`UPDATE ${ns(options._connection,"ep_fence")} SET owner_id=$1,epoch=epoch+1
            WHERE singleton AND owner_id=$2 AND epoch=$3::bigint`, [randomUUID(),options._source._owner_id,options._source._epoch]);
        if (changed.rowCount !== 1) throw denied();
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
