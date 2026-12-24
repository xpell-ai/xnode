import {readBoundary} from "./PostgreSQLReadBoundary.js";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { EntityPhysicalIdentity, EntityProviderFindOptions } from "./EntityProvider.js";
import type { EntityLocalUnitOwnerContext } from "./EntityLocalUnit.js";
import { resolvePostgreSQLOwner } from "./PostgreSQLOwnership.js";
import { verifyEntitySchema } from "./PostgreSQLSchema.js";
import { PostgreSQLRuntime, sanitizedPGError } from "./PostgreSQLRuntime.js";
import { type PGLayout, canonicalJSON, decodeRecord, pgError, quote, recordSelect } from "./PostgreSQLValues.js";
import { exactCount, orderSQL, pageOptions, whereSQL } from "./PostgreSQLQuery.js";

export type ManagedBinding = {
    _app_id: string; _env: string; _entities: readonly string[]; _owner_context: EntityLocalUnitOwnerContext;
    _readers: number;
} & ({_lifecycle:"fenced-pool/1"; _exclude?:never} | {_lifecycle?:never; _exclude: () => Promise<void>});
export type ReadGroup = {
    _name: string; _entity: string; _max: number;
    /** AND of equality sets. Values are :parameter or an earlier group's scalar column. */
    _where: Record<string, string[]>; _one?: true;
};
type Row = Record<string, any>;
type Guard = { _entity: string; _id: string; _expect: Row };
type Options = { _until: number; _signal?: AbortSignal };
const issued = new WeakSet<object>();
export type ManagedReads = Awaited<ReturnType<typeof openManagedReads>>;
export type ReadSnapshot = Awaited<ReturnType<ReturnType<ManagedReads["bind"]>>>;
export function assertManagedReads(value: unknown): asserts value is ManagedReads {
    if (!issued.has(value as object)) throw pgError("CONFIG");
}
const pid = (client: PoolClient) => (client as any).processID as number;
const checked = (v: number, max: number) => {
    if (!Number.isSafeInteger(v) || v < 1 || v > max) throw pgError("CONFIG");
    return v;
};
const maxBytes = 4 * 1024 * 1024;
const decode = (l: PGLayout, row: Row) => {
    for (const f of l._fields) if (f._digest && row[f._digest] != null) {
        const hex = row[f._digest];
        if (typeof hex !== "string" || !/^\\x[\da-f]{64}$/.test(hex)) throw pgError("RECORD");
        row[f._digest] = Buffer.from(hex.slice(2), "hex");
    }
    return decodeRecord(l,row);
};

/** A single admitted store generation. No SQL or client callback on the returned handle. */
export async function openManagedReads(runtime: PostgreSQLRuntime, ids: EntityPhysicalIdentity[],
    layouts: Map<string,PGLayout>, ns: (table: string) => string, input: ManagedBinding, valid: () => boolean) {
    const owner = resolvePostgreSQLOwner(input._owner_context, runtime, ids)!;
    const renewable = input._lifecycle === "fenced-pool/1";
    if (!owner?.frame._incarnation || owner.frame._read_only || (renewable ? input._exclude !== undefined : typeof input._exclude !== "function" || input._lifecycle !== undefined) ||
        ids.length < 2 || ids.length > 40) throw pgError("CONFIG");
    const cycle = owner.readGeneration();
    const generation = randomUUID(), frame = owner.frame, size = input._readers;
    let active = false, closing: Promise<void> | undefined, busy = 0;
    const admitted = new Set<PoolClient>();
    let drained:(()=>void)|undefined;
    const close = (): Promise<void> => {
        active = false;
        // With the shared pool, only the runtime owns physical shutdown.
        // Drain in-flight reads before acknowledging handle closure.
        return closing ??= renewable ? new Promise<void>(done=>{
            if(!busy)done();else drained=done;
        }) : Promise.resolve().then(() => readers.end());
    };
    const { readers, writers, count, verify, timeout, schema, connected } = runtime.sharedLifecycle(ids, size, close, renewable);
    const lost = () => { void close(); };
    const readerPids = new Set<number>();
    readers.on("connect", c => readerPids.add(pid(c)));
    readers.on("remove", c => {
        readerPids.delete(pid(c));
        admitted.delete(c);
        if (!renewable) lost();
    });
    readers.on("error", () => { if (!renewable) lost(); });
    if (!renewable) writers.on("remove", lost);
    owner.handle.onLost(lost);
    const layout = (name: string) => {
        const l = layouts.get(name);
        if (!l) throw pgError("PLACEMENT");
        return l;
    };
    const check = () => {
        if (!active || !valid() || cycle !== owner.readGeneration()) { lost(); throw pgError("UNAVAILABLE"); }
        owner.finalCheck();
    };
    const roster: number[] = [owner.backendPID()];
    const stamp = readBoundary(schema, ns);
    let witness = "";
    const boundary = renewable ? `
            AND d.datallowconn AND r.rolcanlogin
            AND has_database_privilege(current_user,d.oid,'CONNECT')
            AND NOT has_database_privilege(current_user,d.oid,'CREATE,TEMP')
            AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
            AND NOT EXISTS (SELECT FROM pg_stat_activity a WHERE a.datid=d.oid AND a.usename=current_user
              AND NOT (a.pid=ANY(ARRAY(SELECT jsonb_array_elements_text($7::jsonb->'sessions')::int))))
            AND EXISTS (SELECT FROM pg_stat_ssl WHERE pid=pg_backend_pid() AND ssl)
            AND ${stamp}=($7::jsonb->>'stamp')` : `
            AND NOT d.datallowconn AND NOT r.rolcanlogin
            AND NOT EXISTS (SELECT FROM pg_roles WHERE oid=d.datdba AND rolcanlogin)
            AND (SELECT array_agg(pid ORDER BY pid) FROM pg_stat_activity WHERE datid=d.oid)=$7::int[]`;
    const gate = `WITH gate AS MATERIALIZED (
        SELECT EXISTS (SELECT FROM ${ns("ep_store_instance")} i
          JOIN ${ns("ep_fence")} f USING (store_id)
          JOIN pg_database d ON d.datname=current_database()
          JOIN pg_roles r ON r.rolname=current_user
          WHERE i.singleton AND ${renewable?"((i.lifecycle='active' AND i.origin IS NULL) OR (i.lifecycle='admitted' AND i.origin IS NOT NULL))":"i.lifecycle='active'"} AND i.store_id=$1 AND i.incarnation=$2
            AND f.singleton AND f.required AND f.owner_id=$3 AND f.epoch=$4
            AND current_user=$5 AND session_user=current_user AND pg_backend_pid()=$6
            AND NOT r.rolsuper AND NOT r.rolcreaterole
            AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolbypassrls
            ${boundary}
            AND EXISTS (SELECT FROM pg_locks WHERE locktype='advisory' AND pid=$8
              AND classid=$9::oid AND objid=$10::oid AND objsubid=1 AND granted)
            AND current_setting('transaction_isolation')='serializable'
            AND current_setting('search_path')='pg_catalog' AND current_setting('TimeZone')='UTC'
            AND current_setting('bytea_output')='hex' AND current_setting('synchronous_commit')='on'
            AND current_setting('fsync')='on' AND current_setting('full_page_writes')='on'
            FOR SHARE OF f) AS ok)`;
    const proof = (client: PoolClient) => [frame._store_id,frame._incarnation,frame._owner_id,frame._epoch,
        owner.runtimeRole(),pid(client),renewable ? JSON.stringify({stamp:witness,sessions:[...connected,...readerPids]}) : roster,owner.backendPID(),...owner.lockIdentity()];
    const all: PoolClient[] = [];
    try {
        for (const [pool,n] of [[writers,count],[readers,renewable?0:size]] as const) {
            for (let i=0; i<n; i++) {
                const client = await pool.connect();
                all.push(client);
                if (!renewable) client.once("error",lost);
                if (!(client as any).connection.stream.authorized || client.getTransactionStatus() !== "I") throw pgError("ROLE");
                roster.push(pid(client));
                if (pool === readers) admitted.add(client);
            }
        }
        roster.sort((a,b) => a-b);
        if (!renewable) await input._exclude();
        else {
            await verify(all[0]);
            witness=(await all[0].query("SELECT "+stamp+" AS value")).rows[0].value;
            if(!/^[0-9a-f]{64}$/.test(witness))throw pgError("ROLE");
        }
        for (const client of all) {
            await verify(client);
            if (admitted.has(client)) {
                await client.query("SET default_transaction_isolation='serializable'");
                if ((await client.query(gate+" SELECT ok FROM gate",proof(client))).rows[0]?.ok !== true) throw pgError("ROLE");
            }
        }
        const first = [...admitted][0];
        if ((await first.query("SELECT FROM pg_prepared_xacts WHERE database=current_database()")).rowCount) throw pgError("ROLE");
        for (const l of layouts.values()) {
            await verifyEntitySchema(first,ns,l);
            const rights = (await first.query(`SELECT has_table_privilege(current_user,$1,'SELECT') AS readable,
                has_table_privilege(current_user,$1,'UPDATE') AS mutable,
                has_table_privilege(current_user,$1,'DELETE') AS removable`,[ns(l._table)])).rows[0];
            if (!rights.readable || rights.mutable !== !l._append_only || rights.removable !== !l._append_only)
                throw pgError("ROLE");
        }
        if (renewable && (await first.query("SELECT "+stamp+" AS value")).rows[0].value!==witness)
            throw pgError("SCHEMA_MISMATCH");
        await owner.probe();
        if (closing || !valid()) throw pgError("UNAVAILABLE");
        owner.finalCheck();
        active = true;
    } catch (error) { lost(); throw sanitizedPGError(error); }
    finally { for (const c of all) c.release(!active); }

    type Query = (sql: string, values: any[]) => Promise<Row>;
    async function lease<T>(options: Options, action: (query: Query) => Promise<T>): Promise<T> {
        check();
        if (busy >= size) throw pgError("POOL_SATURATED");
        const deadline = Math.min(options._until, Date.now()+timeout), signal = options._signal;
        const validate = () => {
            check();
            if (!Number.isSafeInteger(deadline) || Date.now() >= deadline || signal?.aborted) throw pgError("TIMEOUT");
        };
        validate();
        const leave = owner.enter(false);
        busy++;
        let c: PoolClient | undefined, poisoned = false;
        let fault=false;
        const onError=()=>{fault=true;};
        try {
            c = await readers.connect();
            const client = c;
            client.on("error",onError);
            if(renewable && !admitted.has(client)){
                poisoned=true;
                if(!(client as any).connection.stream.authorized || client.getTransactionStatus()!=="I")throw pgError("ROLE");
                await verify(client);
                await client.query("SET default_transaction_isolation='serializable'");
                validate();
                admitted.add(client);
                poisoned=false;
            }
            const query: Query = async (sql,values) => {
                validate();
                poisoned = true;
                if (fault || !admitted.has(client) || client.getTransactionStatus() !== "I") throw pgError("UNAVAILABLE");
                const result = await client.query(gate+sql,[...proof(client),...values]);
                if (fault || client.getTransactionStatus() !== "I" || result.command !== "SELECT" ||
                    result.rows.length !== 1 || result.rows[0].ok !== true) throw pgError("UNAVAILABLE");
                poisoned = false;
                validate();
                return result.rows[0];
            };
            const result = await action(query);
            validate();
            return result;
        } catch (err) {
            if ((!renewable && (poisoned || !c)) || (poisoned && !fault)) lost();
            throw sanitizedPGError(err);
        } finally { c?.off("error",onError); c?.release(poisoned||fault); busy--; leave(); if(!busy)drained?.(); }
    }

    function read(name: string, kind: "get"|"count"|"page", filter: Row, page: EntityProviderFindOptions = {},
        options: Options = { _until: Date.now()+timeout }) {
        const l = layout(name), where = whereSQL(l,filter,10), order = orderSQL(l,page);
        if (l._fields.some(f=>f._type==="hash")) throw pgError("CONFIG");
        const source = ns(l._table)+where._sql, args = [...where._values], { _skip,_limit } = pageOptions(page);
        if (kind === "page" && _limit > 512 || !["get","count","page"].includes(kind)) throw pgError("CONFIG");
        if (kind === "get" && (Object.keys(filter).join() !== "_id" || typeof filter._id !== "string")) throw pgError("CONFIG");
        return lease(options,async query => {
            const total = kind === "get" ? "NULL" : `(SELECT count(*)::text FROM ${source})`;
            const limit = kind === "get" ? 2 : _limit;
            const records = kind === "count" ? "NULL" : `(SELECT json_agg(q) FROM
                (SELECT ${recordSelect(l)} FROM ${source}${order}
                LIMIT $${args.length+11} OFFSET $${args.length+12}) q)`;
            if (kind !== "count") args.push(limit,kind === "get" ? 0 : _skip);
            const row = await query(` SELECT ok, CASE WHEN ok THEN ${total} END AS total,
                CASE WHEN ok THEN ${records} END AS records FROM gate`,args);
            if (kind === "count") return exactCount(row.total);
            if (Buffer.byteLength(JSON.stringify(row.records)) > maxBytes) throw pgError("OVERFLOW");
            const data = (row.records ?? []).map((v: Row)=>decode(l,v));
            if (kind === "get") {
                if (data.length>1) throw pgError("CONSTRAINT");
                return data[0] ?? null;
            }
            return { _data:data, _meta:{ _name:name, _limit,_skip,_records:data.length,_total_records:exactCount(row.total),
                ...(page._include_schema ? {_schema:structuredClone(l._schema)} : {}) }, _vectors_ids:{}, _matrices:{} };
        });
    }

    function bind(groups: readonly ReadGroup[], discovery: number, bytes: number) {
        check();
        checked(bytes,maxBytes);
        checked(groups.length,24);
        checked(discovery,groups.length-1);
        const plan = structuredClone(groups);
        const names = new Map<string,number>(), params = new Set<string>();
        const parts: string[] = [];
        const columns = (l: PGLayout, field: string) => {
            const f = l._fields.find(f=>f._name===field);
            if (!f || f._sql !== "TEXT" || f._type === "hash") throw pgError("CONFIG");
            return quote(f._column);
        };
        for (const [i,g] of plan.entries()) {
            if (!/^[a-z][a-z0-9_]{0,35}$/.test(g._name) || names.has(g._name) ||
                Object.keys(g).some(k=>!["_name","_entity","_where","_max","_one"].includes(k)) ||
                (i<discovery && !g._one) || g._one !== undefined && (g._one!==true || g._max!==1)) throw pgError("CONFIG");
            const l = layout(g._entity);
            checked(g._max,512);
            checked(Object.keys(g._where).length,8);
            const clauses = Object.entries(g._where).map(([field,refs])=>{
                if (!Array.isArray(refs)) throw pgError("CONFIG");
                checked(refs.length,8);
                const col = columns(l,field);
                const terms = refs.map(ref=>{
                    if (typeof ref !== "string") throw pgError("CONFIG");
                    if (/^:[a-z][a-z0-9_]{0,31}$/.test(ref)) {
                        params.add(ref.slice(1));
                        return col+"=$"+(11+[...params].indexOf(ref.slice(1)));
                    }
                    const [parent,source,...rest] = ref.split(".");
                    const j = names.get(parent);
                    if (j === undefined || rest.length) throw pgError("CONFIG");
                    return col+" IN (SELECT "+columns(layout(plan[j]._entity),source)+" FROM g"+j+")";
                });
                return "("+terms.join(" OR ")+")";
            });
            const dependencies = plan.slice(0,i).flatMap((p,j)=>p._one ? ["(SELECT count(*) FROM g"+j+")=1"] : []);
            const lock = l._append_only ? "" : " FOR UPDATE";
            parts.push(`g${i} AS MATERIALIZED (SELECT ${recordSelect(l)} FROM ${ns(l._table)}
                WHERE (SELECT ok FROM gate) AND ${[...dependencies,...clauses].join(" AND ")}
                ${orderSQL(l)} LIMIT ${g._max+1}${lock})`);
            names.set(g._name,i);
        }
        function statement(n:number) {
            const slices = plan.slice(0,n);
            const bounds = slices.map((g,i)=>`(SELECT count(*) <= ${g._max} FROM g${i})`).join(" AND ");
            const weight = slices.map((_,i)=>`(SELECT coalesce(sum(octet_length(row_to_json(r)::text)+2),0) FROM g${i} r)`).join("+");
            const fields = slices.map((_,i)=>`CASE WHEN fits THEN (SELECT coalesce(json_agg(r),'[]') FROM g${i} r) END AS data${i},
                (SELECT count(*)::int FROM g${i}) AS n${i}`).join(",");
            return ", "+parts.slice(0,n).join(",")+ `, sizes AS MATERIALIZED (
                SELECT (${bounds}) AND (${weight})+2048 <= ${bytes} AS fits)
                SELECT ok, fits, pg_current_xact_id()::text AS xid, ${fields} FROM gate CROSS JOIN sizes`;
        }
        const first = statement(discovery), second = statement(plan.length);
        const required = [...params];
        const early = new Set(plan.slice(0,discovery).flatMap(g=>Object.values(g._where).flat().filter(k=>k.startsWith(":"))));
        return (values: Record<string,string>, options: Options) => {
            const args = required.map(k=>values[k]);
            if (!required.every(k=>Object.hasOwn(values,k)) || Object.keys(values).length!==args.length || args.some(v=>typeof v!=="string" || !v || v.length>256 || v.includes("\0")))
                throw pgError("VALUE");
            const until = Math.min(options._until,Date.now()+timeout), signal = options._signal;
            return lease(options,async query=>{
                const unpack = (row: Row,n:number) => {
                    const rows = new Map<string,Row[]>();
                    for (const [i,g] of plan.slice(0,n).entries()) {
                        const count = row["n"+i];
                        if (g._one && count!==1) throw pgError("DENIED",{ _group:g._name });
                        if (count>g._max) throw pgError("OVERFLOW",{ _group:g._name });
                    }
                    if (!row.fits) throw pgError("OVERFLOW");
                    for (const [i,g] of plan.slice(0,n).entries()) {
                        const list = row["data"+i];
                        if (!Array.isArray(list) || list.length !== row["n"+i]) throw pgError("RECORD");
                        rows.set(g._name,list.map(r=>decode(layout(g._entity),r)));
                    }
                    return rows;
                };
                const identity = unpack(await query(first,args.slice(0,early.size)),discovery);
                const result = await query(second,args), data = unpack(result,plan.length);
                for (const [key,v] of identity)
                    if (canonicalJSON(v)!==canonicalJSON(data.get(key))) throw pgError("DENIED");
                if (!/^[1-9][0-9]*$/.test(result.xid)) throw pgError("RECORD");
                // Only issued after ReadyForQuery (idle) for an acknowledged, implicit,
                // serializable transaction. No write attestation or local-unit emulation.
                const attest = () => {
                    check();
                    if (Date.now()>=until || signal?.aborted) throw pgError("TIMEOUT");
                };
                const guard = (unit: string, records: readonly Guard[], limit: 8|10) => {
                    attest();
                    if (!unit || ![8,10].includes(limit) || !records.length || records.length>limit ||
                        new Set(records.map(r=>r._entity)).size>8 ||
                        new Set(records.map(r=>JSON.stringify([r._entity,r._id]))).size!==records.length ||
                        Buffer.byteLength(canonicalJSON({_unit_id:unit,_records:records,_valid_until:until}))>65536)
                        throw pgError("CONSTRAINT");
                    for (const op of records) {
                        if (Object.keys(op).sort().join()!=="_entity,_expect,_id" || !op._expect ||
                            !plan.some(g=>g._entity===op._entity && data.get(g._name)!.some(r=>
                                r._id===op._id && canonicalJSON(r)===canonicalJSON(op._expect)))) throw pgError("CONFLICT");
                    }
                    return Object.freeze({ _type:"locked-read/1",_unit_id:unit,_records:records.length,
                        _generation:generation,_transaction:result.xid,_epoch:frame._epoch });
                };
                return Object.freeze({ guard, attest, rows(key:string) {
                    attest();
                    if (!data.has(key)) throw pgError("PLACEMENT");
                    return structuredClone(data.get(key)!);
                } });
            });
        };
    }
    const handle = Object.freeze({ bind, read, close, check,
        descriptor:Object.freeze({ _version:"entity-read/0.2", _provider:"postgresql",
            _app_id:input._app_id,_env:input._env,_generation:generation,_store:frame._store_id,_epoch:frame._epoch,
            _incarnation:frame._incarnation,_role:owner.runtimeRole(),_readers:size,_bytes:maxBytes,
            _groups:24,_rows:512,_statements:2,_leases:1,_order:"native-c-null-first-asc",
            _features:Object.freeze(["scoped_read","exact_page","grouped_sets","statement_snapshot","bounded_evidence",
                ...(renewable?["fenced-pool/1"]:[]),"typed_failure","paired_read","managed_generation","locked-read/1"]) }) });
    // All admission leases have been returned. A pause here would retire
    // the generation just captured. Recheck before issuing the handle.
    try { await owner.verifyReadiness(); check(); }
    catch (error) { await close(); throw error; }
    issued.add(handle);
    return handle;
}
