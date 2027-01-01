import {RECOVERY_TABLES,RECOVERY_FUNCTIONS} from "./PostgreSQLRecovery.js";
import fs from "node:fs";
import { Client } from "pg";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { Transform, type Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FileHandle } from "node:fs/promises";
import { canonicalJSON, digest, normalizeScalar, projected, quote, pgError, decodeRecord, recordSelect } from "./PostgreSQLValues.js";
import { pgNamespace, poolConfiguration, sanitizedPGError, type PostgreSQLConnectionOptions } from "./PostgreSQLRuntime.js";
import { postgresqlInventory, verifyEntitySchema, type PostgreSQLStoreEntity } from "./PostgreSQLSchema.js";
import { assertPostgreSQLPause, type PostgreSQLStoreOwner, type PostgreSQLWritePause } from "./PostgreSQLOwnership.js";

export type PostgreSQLNativeSnapshot = Readonly<{
    _store_id: string; _inventory_sha256: string; _schema_version: 3 | 4 | 5;
    _entities: readonly { _physical_identity: string; _logical_entity: string; _definition_sha256: string;
        _layout_sha256: string; _records: Record<string, any>[] }[];
}>;
export type PostgreSQLPausedStore = { _owner: PostgreSQLStoreOwner; _pause: PostgreSQLWritePause; _connection: PostgreSQLConnectionOptions };
const restoredTargets = new WeakMap<object, {identity:string;_archive_sha256:string}>();
/** Pinned pg cleanup, including a connect that has not installed end listeners. */
function cancelNativeClient(client: Client) {
    const pinned = client as any;
    clearTimeout(pinned.connectionTimeoutHandle);
    pinned.connection?.stream?.on("error", () => {});
    pinned.connection?.stream?.destroy();
    void client.end().catch(() => {});
}
const targetIdentity = (c: PostgreSQLConnectionOptions) => {
    const u = new URL(poolConfiguration(c).connectionString!);
    return canonicalJSON([u.hostname,u.port || "5432",c._database,c._schema,c._expected_store_id,c._expected_inventory_sha256,c._expected_schema_version]);
};
/** Internal fixed-maintenance bridge. No serialized restore receipt is authority. */
export function consumeNativePostgreSQLRestore(receipt: object, c: PostgreSQLConnectionOptions) {
    const saved=restoredTargets.get(receipt);
    if (saved?.identity !== targetIdentity(c)) throw pgError("RESTORE_AUTHORITY");
    restoredTargets.delete(receipt);return {_archive_sha256:saved!._archive_sha256};
}

/** Fixed complete snapshot, with physical projection/unique/inventory validation.
 * Native-only, read-only and bounded; never a caller SQL/client/query API.
 */
export async function inspectPostgreSQLStore(options: PostgreSQLPausedStore & { _entities: PostgreSQLStoreEntity[] }): Promise<PostgreSQLNativeSnapshot> {
    const state = assertPostgreSQLPause(options._pause, options._owner, options._connection);
    const inventory = postgresqlInventory(options._entities), c = options._connection;
    if (inventory._sha256 !== c._expected_inventory_sha256 || ![3,4,5].includes(c._expected_schema_version??1)) throw pgError("SCHEMA_MISMATCH");
    const client = new Client({ ...poolConfiguration(c), query_timeout: 5000 });
    client.on("error", () => {});
    let cancelled = false, connected = false, rejectLost!: (error: Error) => void;
    const lost = new Promise<never>((_, reject) => { rejectLost = reject; });
    const off = options._owner.onLost(() => {
        cancelled = true; cancelNativeClient(client); rejectLost(pgError("UNAVAILABLE"));
    });
    const operation = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([client.connect(), lost]); connected = true;
            timer = setTimeout(() => { cancelled = true; cancelNativeClient(client); }, 60000);
            await client.query("SELECT set_config('search_path','pg_catalog',false),set_config('TimeZone','UTC',false)");
            await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
            const meta = (await client.query(`SELECT store_id,schema_version,inventory_sha256 FROM ${pgNamespace(c._schema,"ep_store")} WHERE singleton=TRUE`)).rows;
            if (meta.length !== 1 || meta[0].store_id !== c._expected_store_id || meta[0].schema_version !== c._expected_schema_version || meta[0].inventory_sha256 !== inventory._sha256) throw pgError("STORE_IDENTITY");
            const names = (await client.query("SELECT t.relname,t.relkind,t.relpersistence FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=$1 AND t.relkind IN ('r','p','f','v','m','S') ORDER BY t.relname", [c._schema])).rows;
            const expected = ["ep_store","ep_migrations","ep_entities","ep_fence",...(c._expected_schema_version===5?[...RECOVERY_TABLES,"ep_change"]:c._expected_schema_version===4?RECOVERY_TABLES:[]),...inventory._layouts.map(l => l._table)].sort();
            if (canonicalJSON(names.map(n => n.relname).sort()) !== canonicalJSON(expected) || names.some(n => n.relkind !== "r" || n.relpersistence !== "p")) throw pgError("SCHEMA_MISMATCH");
            const functions = (await client.query("SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname=$1 ORDER BY p.proname", [c._schema])).rows;
            const requiredFunctions = inventory._layouts.flatMap(l => ["g_","u_"].map(prefix => prefix + digest(l._table).slice(0,48))).concat((c._expected_schema_version??1)>=4?[...RECOVERY_FUNCTIONS]:[]).sort();
            if (canonicalJSON(functions.map(f => f.proname)) !== canonicalJSON(requiredFunctions)) throw pgError("SCHEMA_MISMATCH");
            const output: PostgreSQLNativeSnapshot["_entities"][number][] = [];
            let bytes = 0, count = 0;
            for (const layout of inventory._layouts) {
                assertPostgreSQLPause(options._pause, options._owner);
                await verifyEntitySchema(client as any, name => pgNamespace(c._schema, name), layout);
                const records: Record<string, any>[] = [], unique = new Map(layout._fields.filter(f => f._unique).map(f => [f._name, new Set<string>()]));
                await client.query(`DECLARE ep_snapshot_cursor NO SCROLL CURSOR FOR SELECT ${recordSelect(layout)} FROM ${pgNamespace(c._schema,layout._table)} ORDER BY ${quote(layout._row_key)}`);
                for (;;) {
                    const rows = (await client.query("FETCH FORWARD 1000 FROM ep_snapshot_cursor")).rows;
                    if (!rows.length) break;
                    for (const row of rows) {
                        const record = decodeRecord(layout, row);
                        bytes += Buffer.byteLength(JSON.stringify(record)); if (++count > 1000000 || bytes > 512 * 1024 * 1024) throw pgError("SNAPSHOT_LIMIT");
                        if (!record || Array.isArray(record) || Object.keys(record).some(k => !Object.hasOwn(layout._schema,k))) throw pgError("VALUE");
                        for (const f of layout._fields) {
                            const value = record[f._name];
                            if (value === undefined || value === null) { if (f._required) throw pgError("REQUIRED"); }
                            else if (canonicalJSON(normalizeScalar(layout,f._name,value)) !== canonicalJSON(value)) throw pgError("VALUE");
                            if (value !== undefined && value !== null && unique.has(f._name)) {
                                const key = canonicalJSON(value);
                                const seen = unique.get(f._name)!; if (seen.has(key)) throw pgError("CONSTRAINT"); seen.add(key);
                            }
                        }
                        records.push(record);
                    }
                    assertPostgreSQLPause(options._pause, options._owner);
                }
                await client.query("CLOSE ep_snapshot_cursor");
                output.push({ _physical_identity: layout._identity, _logical_entity: layout._definition._id,
                    _definition_sha256: layout._definition_hash, _layout_sha256: layout._layout_hash, _records: records });
            }
            await client.query("COMMIT"); await options._owner.probe(); assertPostgreSQLPause(options._pause,options._owner);
            return { _store_id:c._expected_store_id,_inventory_sha256:inventory._sha256,_schema_version:c._expected_schema_version as 3|4|5,_entities:output };
        } catch(error) { if(connected&&!cancelled)try { await client.query("ROLLBACK"); } catch {} throw sanitizedPGError(error); }
        finally { clearTimeout(timer); off(); if(cancelled||!connected)cancelNativeClient(client);else await client.end().catch(() => {}); }
    })();
    state.trackJob(operation); return operation;
}


export type PostgreSQLNativeTool = Readonly<{ _path: string; _sha256: string }>;
function checkedTool(tool: PostgreSQLNativeTool, name: "pg_dump" | "pg_restore") {
    if (!tool || Object.keys(tool).sort().join() !== "_path,_sha256" || !/^[a-f0-9]{64}$/.test(tool._sha256) ||
        !tool._path.startsWith("/") || fs.realpathSync(tool._path) !== tool._path) throw pgError("NATIVE_TOOL");
    const stat = fs.lstatSync(tool._path);
    if (!stat.isFile() || stat.nlink !== 1 || createHash("sha256").update(fs.readFileSync(tool._path)).digest("hex") !== tool._sha256) throw pgError("NATIVE_TOOL");
    const version = spawnSync(tool._path, ["--version"], { encoding:"utf8",timeout:1000,maxBuffer:4096,env:{ LANG:"C",LC_ALL:"C" } });
    if (version.status !== 0 || version.stdout.trim() !== name + " (PostgreSQL) 17.12") throw pgError("NATIVE_TOOL");
    return tool._path;
}
function nativeEnvironment(c: PostgreSQLConnectionOptions) {
    const uri = new URL(poolConfiguration(c).connectionString!);
    return { LANG:"C",LC_ALL:"C",TZ:"UTC",PGHOST:uri.hostname.replace(/^\[|\]$/g,""),PGPORT:uri.port || "5432",
        PGDATABASE:c._database,PGUSER:decodeURIComponent(uri.username),PGPASSWORD:decodeURIComponent(uri.password),
        PGPASSFILE:"/dev/null",PGSSLMODE:c._tls._mode === "verify" ? "verify-full" : "disable",
        ...(c._tls._ca_file ? { PGSSLROOTCERT:c._tls._ca_file } : {}),PGCONNECT_TIMEOUT:"5",
        PGOPTIONS:"-c search_path=pg_catalog -c statement_timeout=60000 -c lock_timeout=1000 -c synchronous_commit=on" };
}
async function checkReadOnlyBackupRole(c: PostgreSQLConnectionOptions, signal: AbortSignal) {
    const client = new Client(poolConfiguration(c)); client.on("error", () => {});
    let connected=false,rejectAbort!:(error:Error)=>void;
    const aborted=new Promise<never>((_,reject)=>{rejectAbort=reject;});
    const stop = () => { cancelNativeClient(client);rejectAbort(pgError("UNAVAILABLE")); }; signal.addEventListener("abort",stop,{once:true});
    try {
        if (signal.aborted) throw pgError("UNAVAILABLE");
        await Promise.race([client.connect(),aborted]);connected=true;
        const role = (await client.query(`SELECT current_database() AS database,current_setting('server_version_num') AS version,
            current_setting('fsync') AS fsync,current_setting('full_page_writes') AS pages,
            r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
            has_database_privilege(current_user,current_database(),'CREATE,TEMP') AS unsafe_database,
            has_schema_privilege(current_user,$1,'CREATE') AS unsafe_schema,
            pg_has_role(current_user,n.nspowner,'MEMBER') AS owner_member
            FROM pg_roles r JOIN pg_namespace n ON n.nspname=$1 WHERE r.rolname=current_user`,[c._schema])).rows[0];
        if (!role || role.database !== c._database || role.version !== "170012" || role.fsync !== "on" || role.pages !== "on" ||
            ["rolsuper","rolcreatedb","rolcreaterole","rolreplication","rolbypassrls","unsafe_database","unsafe_schema","owner_member"].some(k => role[k])) throw pgError("ROLE");
        const tables = (await client.query(`SELECT has_table_privilege(current_user,t.oid,'SELECT') AS readable,
            pg_has_role(current_user,t.relowner,'MEMBER') AS owner,
            has_table_privilege(current_user,t.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') AS unsafe,
            has_any_column_privilege(current_user,t.oid,'INSERT,UPDATE') AS writable FROM pg_class t
            JOIN pg_namespace n ON n.oid=t.relnamespace WHERE n.nspname=$1 AND t.relkind='r'`,[c._schema])).rows;
        if (!tables.length || tables.some(r => !r.readable || r.owner || r.unsafe || r.writable)) throw pgError("ROLE");
        const meta = (await client.query(`SELECT store_id,schema_version,inventory_sha256 FROM ${pgNamespace(c._schema,"ep_store")} WHERE singleton=TRUE`)).rows;
        if (meta.length !== 1 || meta[0].store_id !== c._expected_store_id || meta[0].schema_version !== c._expected_schema_version ||
            meta[0].inventory_sha256 !== c._expected_inventory_sha256) throw pgError("STORE_IDENTITY");
        if(c._expected_schema_version===5) return await trackedStampDigest(client,c);
    } finally { signal.removeEventListener("abort",stop);if(signal.aborted||!connected)cancelNativeClient(client);else await client.end().catch(() => {}); }
}
function byteCounter(maximum = 512 * 1024 * 1024) {
    let bytes = 0; const digest = createHash("sha256");
    const stream = new Transform({ transform(chunk:Buffer,_encoding,done) {
        bytes += chunk.length;
        if (bytes > maximum) done(pgError("BACKUP_LIMIT"));
        else { digest.update(chunk); done(null,chunk); }
    }});
    return { stream, result: () => ({ _bytes:bytes,_sha256:digest.digest("hex") }) };
}
async function nativeRun(tool: string, args: string[], c: PostgreSQLConnectionOptions,
    signal: AbortSignal, io: { _output: Writable } | { _input: FileHandle }) {
    if (signal.aborted) throw pgError("UNAVAILABLE");
    const child = spawn(tool,args,{env:nativeEnvironment(c),stdio:["pipe","pipe","pipe"],shell:false});
    // Native stderr is drained, never copied into errors/logs or returned to callers.
    child.stderr.resume();
    let force:ReturnType<typeof setTimeout>|undefined;
    const cancel = () => { child.kill("SIGTERM"); force = setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); },1000); };
    signal.addEventListener("abort",cancel,{once:true});
    const exited = new Promise<void>((resolve,reject) => {
        child.once("error",() => reject(pgError("NATIVE_TOOL")));
        child.once("close",code => code === 0 && !signal.aborted ? resolve() : reject(pgError("NATIVE_TOOL")));
    });
    const counter = byteCounter();
    try {
        if ("_output" in io) {
            child.stdin.end();
            await Promise.all([pipeline(child.stdout,counter.stream,io._output,{signal}),exited]);
        } else {
            child.stdout.resume();
            await Promise.all([pipeline(io._input.createReadStream({start:0,autoClose:false}),counter.stream,child.stdin,{signal}),exited]);
        }
        return counter.result();
    } finally {
        signal.removeEventListener("abort",cancel); clearTimeout(force);
        if (child.exitCode === null) child.kill("SIGKILL");
        await exited.catch(() => {});
    }
}
// A restore may only retire the writer that produced this exact archive.
// Every committed tracked effect replaces its lane-0 stamp, even on delete or undo.
const dumps = new WeakMap<PostgreSQLStoreOwner,{hash:string;cut:string}>();
async function trackedStampDigest(client:Client,c:PostgreSQLConnectionOptions) {
    const result=await client.query(`SELECT space,key,stamp FROM ${pgNamespace(c._schema,"ep_change")}`+
        " WHERE lane=0 ORDER BY space,key");
    return digest(canonicalJSON(result.rows));
}
export async function requireCurrentDump(client:Client,c:PostgreSQLConnectionOptions,owner:PostgreSQLStoreOwner,hash:string) {
    const saved=dumps.get(owner);
    if(!saved||saved.hash!==hash||saved.cut!==await trackedStampDigest(client,c))throw pgError("SOURCE_RETIREMENT");
}

/** Fixed native pg_dump into a caller-owned encryption stream. Ownership must remain quiesced. */
export async function dumpPostgreSQLStore(options: PostgreSQLPausedStore & { _tool: PostgreSQLNativeTool; _output: Writable }) {
    const state = assertPostgreSQLPause(options._pause,options._owner,options._connection);
    const tool = checkedTool(options._tool,"pg_dump"), abort = new AbortController();
    const off = options._owner.onLost(() => abort.abort());
    const timer = setTimeout(() => abort.abort(),60000);
    const operation = (async () => {
        try {
            await options._owner.probe();
            await state.verifyPredecessor();
            const cut=await checkReadOnlyBackupRole(options._connection,abort.signal);
            const receipt = await nativeRun(tool,["--format=custom","--no-password","--no-owner","--no-acl",
                "--schema="+options._connection._schema,"--dbname="+options._connection._database],options._connection,abort.signal,{_output:options._output});
            await options._owner.probe(); assertPostgreSQLPause(options._pause,options._owner);
            if(options._connection._expected_schema_version===5) {
                if(!cut||state.frame._read_only)throw pgError("RESTORE_AUTHORITY");
                dumps.set(options._owner,{hash:receipt._sha256,cut});
            }
            return { ...receipt,_store_id:options._connection._expected_store_id,_server_version:"17.12" as const,_tool_sha256:options._tool._sha256 };
        } catch(error) { throw sanitizedPGError(error); }
        finally { clearTimeout(timer);off(); }
    })();
    state.trackJob(operation); return operation;
}

/** Trusted authenticated, unlinked scratch only. Verifies complete input before executing native restore. */
export async function restorePostgreSQLStore(options: { _connection:PostgreSQLConnectionOptions; _tool:PostgreSQLNativeTool;
    _archive:FileHandle; _archive_sha256:string; _authorize_empty_target:true }) {
    if (options._authorize_empty_target !== true || !/^[a-f0-9]{64}$/.test(options._archive_sha256)) throw pgError("RESTORE_AUTHORITY");
    const stat = await options._archive.stat();
    if (!stat.isFile() || stat.nlink !== 0 || (stat.mode & 0o077) !== 0 || stat.size > 512 * 1024 * 1024) throw pgError("RESTORE_AUTHORITY");
    const hash = createHash("sha256");
    for await (const bytes of options._archive.createReadStream({start:0,autoClose:false})) hash.update(bytes);
    if (hash.digest("hex") !== options._archive_sha256) throw pgError("RESTORE_AUTHORITY");
    const tool = checkedTool(options._tool,"pg_restore"), c=options._connection;
    const client = new Client(poolConfiguration(c));client.on("error",()=>{});
    let connected=false,rejectAbort!:(error:Error)=>void;
    const aborted=new Promise<never>((_,reject)=>{rejectAbort=reject;});
    const abort = new AbortController(), timer=setTimeout(()=>{abort.abort();cancelNativeClient(client);rejectAbort(pgError("UNAVAILABLE"));},60000);
    try {
        await Promise.race([client.connect(),aborted]);connected=true;
        const role = (await client.query(`SELECT current_database() AS database,current_setting('server_version_num') AS version,
            r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
            (SELECT datdba=r.oid FROM pg_database WHERE datname=current_database()) AS owner
            FROM pg_roles r WHERE rolname=current_user`)).rows[0];
        if (!role || role.database!==c._database || role.version!=="170012" || !role.owner ||
            ["rolsuper","rolcreatedb","rolcreaterole","rolreplication","rolbypassrls"].some(k=>role[k])) throw pgError("ROLE");
        if (!(await client.query("SELECT pg_try_advisory_lock(hashtextextended(current_database() || ':' || $1,0)) AS acquired",[c._schema])).rows[0].acquired)
            throw pgError("RESTORE_BUSY");
        const objects=(await client.query(`SELECT EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
            WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%')
            OR EXISTS(SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public','pg_catalog','information_schema','pg_toast')
                AND nspname NOT LIKE 'pg_temp%' AND nspname NOT LIKE 'pg_toast_temp%')
            OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public')
            OR EXISTS(SELECT 1 FROM pg_extension WHERE extname<>'plpgsql') AS nonempty`)).rows[0];
        if(objects.nonempty)throw pgError("TARGET_NOT_EMPTY");
        const receipt=await nativeRun(tool,["--single-transaction","--exit-on-error","--no-password","--no-owner","--no-acl",
            "--dbname="+c._database],c,abort.signal,{_input:options._archive});
        if(receipt._sha256!==options._archive_sha256)throw pgError("RESTORE_AUTHORITY");
        const result=Object.freeze({...receipt,_state:"restored-pending-qualification" as const});
        restoredTargets.set(result,{identity:targetIdentity(c),_archive_sha256:options._archive_sha256}); return result;
    }catch(error){throw sanitizedPGError(error);}
    finally{clearTimeout(timer);if(abort.signal.aborted||!connected)cancelNativeClient(client);else await client.end().catch(()=>{});}
}
