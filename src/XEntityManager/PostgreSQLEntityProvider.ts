import { openManagedReads, type ManagedBinding } from "./ManagedReads.js";
import { captureChanges } from "./PostgreSQLChanges.js";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { PoolClient } from "pg";
import { aggregateEntityRecords, unsupportedEntityProviderCapabilityError, type EntityProvider, type EntityProviderCapability,
    type EntityProviderCapabilityName, type EntityProviderConstructionOptions, type EntityProviderFindOptions, type EntityAggregationRequest } from "./EntityProvider.js";
import { sanitizedPGError, PostgreSQLRuntime, getPostgreSQLRuntime } from "./PostgreSQLRuntime.js";
import { verifyEntitySchema, assertPostgreSQLIdentity, verifyPostgreSQLFence } from "./PostgreSQLSchema.js";
import { localUnitError, type EntityLocalUnit } from "./EntityLocalUnit.js";
import type { LocalUnitExecution } from "./EntityLocalUnitBackend.js";
import { preparePostgreSQLUnit, executePostgreSQLUnit, type PostgreSQLUnitEntity } from "./PostgreSQLLocalUnit.js";
import { layoutFor, normalizeScalar, pgError, prepareRecord, projected, quote, sqliteStringKey, decodeRecord, recordColumns, recordValues, recordSelect, type PGLayout } from "./PostgreSQLValues.js";
import { exactCount, orderSQL, pageOptions, PG_OPERATORS, whereSQL } from "./PostgreSQLQuery.js";
import { resolvePostgreSQLOwner } from "./PostgreSQLOwnership.js";

export class PostgreSQLEntityProvider implements EntityProvider {
    readonly _provider = "postgresql" as const;
    readonly _provider_type = "postgresql-entity";
    readonly _physical_entity_name: string;
    #identity: EntityProviderConstructionOptions["_physical_identity"];
    #runtime: PostgreSQLRuntime;
    #layout: PGLayout;
    #initialized = false;
    #disposed = false;

    constructor(options: EntityProviderConstructionOptions) {
        assertPostgreSQLIdentity(options._definition, options._physical_identity);
        const runtime = getPostgreSQLRuntime(options._runtime_context?._postgresql);
        if (!(runtime instanceof PostgreSQLRuntime) || options._physical_identity._provider !== "postgresql"
            || runtime.resolveProvider(options._definition, options._physical_identity) !== "postgresql") throw pgError("CONFIG");
        this.#runtime = runtime;
        this.#identity = JSON.parse(JSON.stringify(options._physical_identity));
        this._physical_entity_name = this.#identity._physical_entity_name;
        this.#layout = layoutFor(options._definition, this.#identity._physical_identity, runtime.physicalTable(this.#identity));
    }

    #namespace = (name: string) => this.#runtime.namespace(this.#identity, name);
    static async admitShared(providers: Map<string, PostgreSQLEntityProvider>, input: ManagedBinding, valid: () => boolean) {
        const items = [...providers.values()], first = items[0];
        if (!first || items.some(p => p.#runtime !== first.#runtime || p.#selected ||
            !p.#initialized || p.#disposed)) throw pgError("PLACEMENT");
        const layouts = new Map([...providers].map(([name,p]) => [name, p.#layout]));
        return openManagedReads(first.#runtime, items.map(p => p.#identity), layouts, first.#namespace,
            input, () => valid() && items.every(p => p.#initialized && !p.#disposed));
    }

    // One irreversible profile selection per binding, never controlled by entity JSON.
    #selected = false;
    #reader?: ReturnType<PostgreSQLRuntime["reserveFixtureReader"]>;
    #session?: PoolClient;
    #busy = false;
    #pid = 0;

    async admitFixtureReader(exclude: () => Promise<void>) {
        if (this.#selected || !this.#initialized || this.#disposed) throw pgError("UNAVAILABLE");
        this.#selected = true;
        // Reject other layouts, including names that could shadow the control projection.
        const fields = this.#layout._fields;
        if (fields.map(f => f._name).sort().join() !== "_created_at,_id,_updated_at,active,name,note,score" ||
            fields.some(f => f._type === "hash")) throw pgError("CONFIG");
        const reader = this.#reader = this.#runtime.reserveFixtureReader(this.#identity);
        const { pool, owner } = reader;
        const lost = () => { void this.#invalidate(); };
        pool.on("error", lost);
        owner.handle.onLost(lost);
        let client: PoolClient | undefined;
        try {
            client = await pool.connect();
            client.on("error", lost);
            client.on("end", lost);
            if (!(client as any).connection.stream.authorized) throw pgError("ROLE");
            await exclude();
            await reader.verify(client);
            await client.query("SET default_transaction_read_only=on");
            // The controller closes the DB to every new backend, including privileged logins.
            // A client left over from setup, a prepared transaction or a write grant denies admission.
            const check = (await client.query(`SELECT pg_backend_pid() AS pid,
                NOT d.datallowconn AND current_user=session_user AND current_user=$1
                AND current_setting('transaction_read_only')='on'
                AND NOT EXISTS (SELECT FROM pg_prepared_xacts WHERE database=current_database())
                AND (SELECT array_agg(pid ORDER BY pid) FROM pg_stat_activity WHERE datid=d.oid)
                    = ARRAY[least(pg_backend_pid(),$2::int),greatest(pg_backend_pid(),$2::int)]
                AND NOT EXISTS (SELECT FROM pg_roles WHERE (rolname=current_user OR oid=d.datdba) AND rolcanlogin)
                AND NOT has_table_privilege(current_user,$3,'DELETE,TRUNCATE,TRIGGER')
                AND NOT has_any_column_privilege(current_user,$3,'INSERT,UPDATE') AS ok
                FROM pg_database d WHERE datname=current_database()`,
                [reader.role, owner.backendPID(), this.#namespace(this.#layout._table)])).rows[0];
            if (check?.ok !== true) throw pgError("ROLE");
            await verifyEntitySchema(client, this.#namespace, this.#layout);
            await owner.probe();
            owner.finalCheck();
            this.#pid = check.pid;
            if (this.#disposed || this.#reader !== reader || client.getTransactionStatus() !== "I" ||
                !(await client.query(this.#gate() + " SELECT ok FROM gate", this.#proof())).rows[0]?.ok)
                throw pgError("UNAVAILABLE");
            owner.finalCheck();
            if (this.#disposed || this.#reader !== reader) throw pgError("UNAVAILABLE");
            this.#session = client;
            client.release();
        } catch (error) {
            client?.release(true);
            await this.#invalidate();
            throw sanitizedPGError(error);
        }
    }

    async #invalidate() {
        const reader = this.#reader;
        this.#session = undefined;
        this.#reader = undefined;
        await reader?.close();
    }

    #proof() {
        const reader = this.#reader!, f = reader.owner.frame;
        return [f._store_id, f._incarnation, f._owner_id, f._epoch, this.#layout._identity,
            this.#layout._layout_hash, this.#pid, reader.role];
    }

    #gate() {
        return `WITH gate AS MATERIALIZED (SELECT EXISTS (
            SELECT FROM ${this.#namespace("ep_store_instance")} i
            JOIN ${this.#namespace("ep_fence")} f USING (store_id)
            CROSS JOIN ${this.#namespace("ep_entities")} e
            WHERE i.singleton AND i.store_id=$1 AND i.incarnation=$2 AND i.lifecycle='active'
              AND f.singleton AND f.required AND f.owner_id=$3 AND f.epoch=$4
              AND e.physical_identity=$5 AND e.layout_sha256=$6
              AND pg_backend_pid()=$7 AND current_user=$8 AND session_user=current_user
              AND current_setting('transaction_read_only')='on'
              AND current_setting('search_path')='pg_catalog'
              AND current_setting('TimeZone')='UTC') AS ok)`;
    }

    deliveryCheck(started?: number) {
        if (!this.#selected) return;
        if (started !== undefined && this.#reader && performance.now() - started >= this.#reader.statement)
            throw pgError("TIMEOUT");
        if (!this.#session || this.#disposed || !this.#reader) throw pgError("UNAVAILABLE");
        this.#reader.owner.finalCheck();
    }

    async #read<T>(sql: string, values: any[], decode: (rows: any[]) => T) {
        this.deliveryCheck();
        const reader = this.#reader!;
        if (this.#busy) throw pgError("POOL_SATURATED");
        const leave = reader.owner.enter(false);
        const deadline = performance.now() + reader.statement;
        this.#busy = true;
        let client: PoolClient | undefined;
        try {
            client = await reader.pool.connect();
            this.deliveryCheck();
            if (client !== this.#session || client.getTransactionStatus() !== "I") throw pgError("UNAVAILABLE");
            const result = await client.query(this.#gate() + sql, [...this.#proof(), ...values]);
            if (client.getTransactionStatus() !== "I" || result.command !== "SELECT" ||
                !result.rows.length || result.rows.some(row => row.ok !== true)) throw pgError("UNAVAILABLE");
            const value = decode(result.rows);
            this.deliveryCheck();
            if (performance.now() >= deadline) throw pgError("TIMEOUT");
            client.release();
            return value;
        } catch (error) {
            client?.release(true);
            await this.#invalidate();
            throw sanitizedPGError(error);
        } finally { leave(); this.#busy = false; }
    }

    /** Recheck without resetting registration or changing the selected provider profile. */
    async verifyOwnerLayout() {
        if (!this.#initialized || this.#disposed || this.#selected) throw pgError("NOT_READY");
        await this.#runtime.transaction(this.#identity, false, client => verifyEntitySchema(client, this.#namespace, this.#layout));
    }
    async init() {
        if (this.#selected) throw pgError("UNAVAILABLE");
        this.#initialized = false;
        await this.#runtime.transaction(this.#identity, false, client => verifyEntitySchema(client, this.#namespace, this.#layout));
        this.#disposed = false; this.#initialized = true;
    }
    async syncSchema(definition: any) {
        const layout = layoutFor(definition, this.#identity._physical_identity, this.#layout._table);
        if (layout._definition_hash !== this.#layout._definition_hash || layout._layout_hash !== this.#layout._layout_hash) throw pgError("SCHEMA_MISMATCH");
        await this.init();
    }
    async #operation<T>(write: boolean, action: (client: PoolClient) => Promise<T>) {
        if (!this.#initialized || this.#disposed || this.#selected) throw pgError("UNAVAILABLE");
        const owner = write ? this.#runtime.ordinaryOwner(this.#identity) : undefined;
        const leave = owner?.enter();
        try { return await this.#runtime.transaction(this.#identity, write, async client => {
            await verifyEntitySchema(client, this.#namespace, this.#layout);
            if (write && this.#runtime.localUnitStore([this.#identity])._schema_version >= 3) {
                // P2 has no production issuer. Ordinary CRUD must not bypass a required fence.
                const store = this.#runtime.localUnitStore([this.#identity]);
                await verifyPostgreSQLFence(client, this.#namespace, store._id, owner?.frame);
            }
            return action(client);
        }, () => owner?.finalCheck()); } finally { leave?.(); }
    }
    private static localUnitState(providers: ReadonlyMap<string, PostgreSQLEntityProvider>) {
        const list = [...providers.values()], first = list[0];
        if (!first || list.some(p => !p.#initialized || p.#disposed || p.#runtime !== first.#runtime || p.#identity._storage_scope !== "app")) throw localUnitError("E_ENTITY_LOCAL_UNIT_STORAGE");
        const store = first.#runtime.localUnitStore(list.map(p => p.#identity));
        const entities = new Map<string, PostgreSQLUnitEntity>([...providers].map(([name, p]) => [name, { _layout: p.#layout, _namespace: p.#namespace }]));
        return { first, store, entities };
    }
    /** Internal native bounded adapter. No SQL/client handle is returned. */
    static localUnitCreateDefaults(provider: PostgreSQLEntityProvider, input: Record<string, unknown>): Record<string, unknown> {
        const layout = provider.#layout;
        return Object.fromEntries(Object.entries(layout._schema).filter(([key, field]) => !Object.hasOwn(input, key) &&
            !["_created_at", "_updated_at"].includes(key) && Object.hasOwn(field, "_default"))
            .map(([key, field]) => [key, normalizeScalar(layout, key, field._default)]));
    }
    static async verifyLocalUnit(providers: ReadonlyMap<string, PostgreSQLEntityProvider>, o: LocalUnitExecution) {
        this.localUnitOwnership(providers, o);
        const { store } = this.localUnitState(providers);
        await this.commitLocalUnit(providers, { _unit_id: randomUUID(),
            _records: [{ _entity: providers.keys().next().value!, _id: randomUUID() }] }, { ...o, _fault: undefined });
        return store;
    }
    static localUnitOwnership(providers: ReadonlyMap<string, PostgreSQLEntityProvider>, o: LocalUnitExecution) {
        const { first } = this.localUnitState(providers);
        const identities = [...providers.values()].map(p => p.#identity);
        const owner = resolvePostgreSQLOwner(o._owner_context, first.#runtime, identities, o._write_entities, true);
        return owner?.handle._ownership ?? { _mode: "unfenced" as const };
    }
    static async commitLocalUnit(providers: ReadonlyMap<string, PostgreSQLEntityProvider>, unit: EntityLocalUnit, o: LocalUnitExecution) {
        const { first, store, entities } = this.localUnitState(providers);
        const identities = [...providers.values()].map(p => p.#identity);
        const writes = unit._records.filter(r => r._create || r._update).map(r => {
            const provider = providers.get(r._entity); return provider ? provider.#identity._logical_entity_id : r._entity;
        });
        const owner = resolvePostgreSQLOwner(o._owner_context, first.#runtime, identities, writes);
        const revalidate = () => { o._revalidate(); this.localUnitState(providers); owner?.check(first.#runtime, identities, writes); };
        const execution = { ...o, _revalidate: revalidate };
        const prepared = await preparePostgreSQLUnit(entities, unit, execution);
        revalidate(); o._fault?.("after_prepare");
        let finalize: (() => void) | undefined;
        const leave = owner?.enter(writes.length > 0);
        try { return await first.#runtime.transaction(first.#identity, true, async client => {
            const result = await executePostgreSQLUnit(client, entities, prepared, store, execution, owner?.frame);
            finalize = result._finalize;
            return { _records: result._records, _changed: result._changed, _durability: result._durability, _ownership: result._ownership };
        }, () => { if (!finalize) throw localUnitError(); finalize(); });
        } finally { leave?.(); }
    }
    #columns() { return recordColumns(this.#layout); }
    #values(record: any) { return recordValues(this.#layout, record); }

    #tracked() { return this.#runtime.localUnitStore([this.#identity])._schema_version===5; }
    async add(input: any) {
        const record = await prepareRecord(this.#layout, input);
        return this.#operation(true, async client => {
            const columns = [this.#layout._row_key, ...this.#columns()], values = [randomUUID(), ...this.#values(record)];
            await client.query(`INSERT INTO ${this.#namespace(this.#layout._table)} (${columns.map(quote).join(",")}) VALUES (${values.map((_, i) => `$${i + 1}`).join(",")})`, values);
            if (this.#tracked()) await captureChanges(client,this.#namespace,[{_entity:this.#identity._logical_entity_id,_after:record}]);
            return record;
        });
    }
    async get(id: string) {
        if (this.#selected) {
            const where = whereSQL(this.#layout, { _id: id }, 8);
            return this.#read(` SELECT gate.ok, data.* FROM gate LEFT JOIN LATERAL
                (SELECT true AS present, ${recordSelect(this.#layout)}
                 FROM ${this.#namespace(this.#layout._table)}${where._sql} LIMIT 2) data ON gate.ok`,
                where._values, rows => {
                    if (rows.length > 1) throw pgError("CONSTRAINT");
                    return rows[0].present ? decodeRecord(this.#layout, rows[0]) : null;
                });
        }
        const where = whereSQL(this.#layout, { _id: id });
        return this.#operation(false, async client => {
            const rows = (await client.query(`SELECT ${recordSelect(this.#layout)} FROM ${this.#namespace(this.#layout._table)}${where._sql}`, where._values)).rows;
            if (rows.length > 1) throw pgError("CONSTRAINT");
            return rows.length ? decodeRecord(this.#layout, rows[0]) : null;
        });
    }
    async find(query: any = {}, options: EntityProviderFindOptions = {}) {
        if (this.#selected) {
            const where = whereSQL(this.#layout, query, 8), page = pageOptions(options), order = orderSQL(this.#layout, options);
            const source = this.#namespace(this.#layout._table) + where._sql;
            const first = 9 + where._values.length;
            // Total survives an empty slice. Outer order is explicit even on equal sort keys.
            return this.#read(` SELECT gate.ok,
                CASE WHEN gate.ok THEN (SELECT count(*)::text FROM ${source}) END AS total, data.*
                FROM gate LEFT JOIN LATERAL (
                    SELECT row_number() OVER (${order}) AS position, ${recordSelect(this.#layout)}
                    FROM ${source}${order} LIMIT $${first} OFFSET $${first + 1}
                ) data ON gate.ok ORDER BY data.position`,
                [...where._values, page._limit, page._skip], rows => {
                    const total = exactCount(rows[0].total);
                    const data = rows.filter(r => r.position !== null).map(r => decodeRecord(this.#layout, r));
                    return { _meta: { _name: this.#identity._logical_entity_id, ...page,
                        _total_records: total, _records: data.length,
                        ...(options._include_schema ? { _schema: structuredClone(this.#layout._schema) } : {}) },
                        _data: data, _vectors_ids: {}, _matrices: {} };
                });
        }
        const where = whereSQL(this.#layout, query), page = pageOptions(options), order = orderSQL(this.#layout, options);
        return this.#operation(false, async client => {
            const total = exactCount((await client.query(`SELECT count(*)::text AS total FROM ${this.#namespace(this.#layout._table)}${where._sql}`, where._values)).rows[0].total);
            const rows = (await client.query(`SELECT ${recordSelect(this.#layout)} FROM ${this.#namespace(this.#layout._table)}${where._sql}${order} LIMIT $${where._values.length + 1} OFFSET $${where._values.length + 2}`, [...where._values, page._limit, page._skip])).rows;
            const data = rows.map(r => decodeRecord(this.#layout, r));
            return { _meta: { _name: this.#identity._logical_entity_id, _skip: page._skip, _limit: page._limit,
                _total_records: total, _records: data.length, ...(options._include_schema ? { _schema: JSON.parse(JSON.stringify(this.#layout._schema)) } : {}) },
                _data: data, _vectors_ids: {}, _matrices: {} };
        });
    }
    async count(query: any = {}) {
        if (this.#selected) {
            const where = whereSQL(this.#layout, query, 8);
            return this.#read(` SELECT ok, CASE WHEN ok THEN (SELECT count(*)::text FROM
                ${this.#namespace(this.#layout._table)}${where._sql}) END AS total FROM gate`,
                where._values, rows => exactCount(rows[0].total));
        }
        const where = whereSQL(this.#layout, query);
        return this.#operation(false, async client => exactCount((await client.query(`SELECT count(*)::text AS total FROM ${this.#namespace(this.#layout._table)}${where._sql}`, where._values)).rows[0].total));
    }
    async update(filter: any, updates: any) {
        if (this.#layout._append_only) throw pgError("APPEND_ONLY");
        if (!filter || !Object.keys(filter).length) throw pgError("QUERY_UNSUPPORTED");
        const where = whereSQL(this.#layout, filter);
        // Hash work and input validation precede BEGIN. Existing Hash values are not rehashed.
        const prepared = await prepareRecord(this.#layout, updates, {});
        return this.#operation(true, async client => {
            const rows = (await client.query(`SELECT ${recordSelect(this.#layout)} FROM ${this.#namespace(this.#layout._table)}${where._sql}${orderSQL(this.#layout, { _sort: { _sort_by: "_id" } })} FOR UPDATE`, where._values)).rows;
            const changes = [];
            for (const row of rows) {
                const old=decodeRecord(this.#layout,row);
                const next = await prepareRecord(this.#layout, prepared, old);
                if (this.#tracked()) changes.push({_entity:this.#identity._logical_entity_id,_before:old,_after:next});
                const values = this.#values(next);
                await client.query(`UPDATE ${this.#namespace(this.#layout._table)} SET ${this.#columns().map((c, i) => `${quote(c)}=$${i + 1}`).join(",")} WHERE ${quote(this.#layout._row_key)}=$${values.length + 1}`, [...values, row[this.#layout._row_key]]);
            }
            if (changes.length) await captureChanges(client,this.#namespace,changes);
            return { _updated: rows.length };
        });
    }
    async delete(filter: any) {
        if (this.#layout._append_only) throw pgError("APPEND_ONLY");
        if (!filter || !Object.keys(filter).length) throw pgError("QUERY_UNSUPPORTED");
        const where = whereSQL(this.#layout, filter);
        return this.#operation(true, async client => {
            const rows = (await client.query(`SELECT ${this.#tracked()?recordSelect(this.#layout):quote(this.#layout._row_key)} FROM ${this.#namespace(this.#layout._table)}${where._sql}${orderSQL(this.#layout, { _sort: { _sort_by: "_id" } })} FOR UPDATE`, where._values)).rows;
            for (const row of rows) await client.query(`DELETE FROM ${this.#namespace(this.#layout._table)} WHERE ${quote(this.#layout._row_key)}=$1`, [row[this.#layout._row_key]]);
            if (this.#tracked()) await captureChanges(client,this.#namespace,rows.map(row=>({
                _entity:this.#identity._logical_entity_id,_before:decodeRecord(this.#layout,row)
            })));
            return { _deleted: rows.length };
        });
    }
    getSchema() { return JSON.parse(JSON.stringify(this.#layout._definition)); }
    getRecords(result: any): any[] { return Array.isArray(result?._data) ? result._data : []; }
    getRecordCount(result: any) { return this.getRecords(result).length; }
    async applyHashFilter(result: any, filter: any) {
        if (filter == null) return result;
        if (typeof filter !== "object" || Array.isArray(filter)) throw pgError("VALUE");
        const entries = Object.entries(filter), records = this.getRecords(result);
        if (!entries.length) return result;
        if (records.length > 25) throw pgError("HASH_FILTER_UNBOUNDED");
        for (const [name, value] of entries) if (typeof value !== "string" || String(this.#layout._schema[name]?._type).toLowerCase() !== "hash") throw pgError("VALUE");
        const data = [];
        for (const record of records) {
            let matches = true;
            for (const [name, value] of entries) {
                try { if (typeof record[name] !== "string" || !await bcrypt.compare(value as string, record[name])) matches = false; }
                catch { throw pgError("VALUE"); }
            }
            if (matches) {
                const copy = { ...record };
                for (const f of this.#layout._fields) if (f._type === "hash") delete copy[f._name];
                data.push(copy);
            }
        }
        return { ...result, _data: data, ...(result?._meta ? { _meta: { ...result._meta, _records: data.length, _total_records: data.length } } : {}) };
    }
    async aggregate(request: EntityAggregationRequest) { return aggregateEntityRecords(request); }
    getCapabilities(): EntityProviderCapability[] {
        return (["hash-verification", "aggregation", "transactions", "operation-atomic-writes", "app-local-atomic-unit", "persistent-storage",
            "server-side-pagination", "exact-count", "unique-scalar-indexes", "query-operators", "runtime-entity-handle", "physical-unregister"] as EntityProviderCapabilityName[])
            .map(name => ({ _name: name, _supported: !["transactions", "runtime-entity-handle", "physical-unregister"].includes(name),
                ...(name === "query-operators" ? { _operators: [...PG_OPERATORS] } : name === "aggregation" ? { _operators: ["sum"] } : {}),
                _description: "Portable PostgreSQL with negotiated bounded native atomic units; no public transaction or raw-client authority. Production ownership issuance is a P3 dependency." }));
    }
    getCapability(name: EntityProviderCapabilityName) { return this.getCapabilities().find(c => c._name === name) ?? { _name: name, _supported: false }; }
    assertCapability(name: EntityProviderCapabilityName) { const c = this.getCapability(name); if (!c._supported) throw unsupportedEntityProviderCapabilityError(this, name); return c; }
    getPhysicalIdentity() { return JSON.parse(JSON.stringify(this.#identity)); }
    getRuntimeEntityHandle(): never { throw unsupportedEntityProviderCapabilityError(this, "runtime-entity-handle"); }
    async dispose() { this.#disposed = true; await this.#invalidate(); this.#initialized = false; return { _disposed: true, _physical_unregistered: false }; }
}
