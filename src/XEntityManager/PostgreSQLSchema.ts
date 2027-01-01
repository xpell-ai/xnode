import { integrityPlan } from "./PostgreSQLIntegrity.js";
import { checkTrackingLayout, trackingDDL, checkTracking, trackingDescription, type PostgreSQLTracking } from "./PostgreSQLChanges.js";
import { catalogFingerprints } from "./PostgreSQLCatalog.js";
import { randomUUID } from "node:crypto";
import { recoveryDDL, recoveryChecksum, recoveryDescription, recoveryState, RECOVERY_TABLES } from "./PostgreSQLRecovery.js";
import { assertPostgreSQLPause, type PostgreSQLStoreOwner, type PostgreSQLWritePause } from "./PostgreSQLOwnership.js";
import type { PostgreSQLRestoreOrigin } from "./PostgreSQLSourceRetirement.js";
import { Pool, type PoolClient } from "pg";
import type { EntityPhysicalIdentity } from "./EntityProvider.js";
import { canonicalJSON, digest, layoutFor, physicalTableNames, literal, pgError, quote, normalizeScalar, projected, type PGLayout } from "./PostgreSQLValues.js";
import { pgNamespace, poolConfiguration, sanitizedPGError, safeIdentifier, type PostgreSQLConnectionOptions } from "./PostgreSQLRuntime.js";
import { resolve_entity_scope_identity } from "./EntityScope.js";
import { localUnitError, type EntityLocalUnitOwnership } from "./EntityLocalUnit.js";
import type { PostgreSQLUnitFence } from "./PostgreSQLLocalUnit.js";

export type PostgreSQLStoreEntity = { _definition: any; _physical_identity: EntityPhysicalIdentity };
export function assertPostgreSQLIdentity(definition: any, identity: EntityPhysicalIdentity) {
    try {
        const parts = identity._physical_identity.split("::");
        const extra = identity as EntityPhysicalIdentity & { _app_id?: string; _env?: string };
        const expected = resolve_entity_scope_identity({ _provider: "postgresql", _entity_id: String(definition._id ?? definition._name ?? ""),
            _storage_scope: definition._storage?._scope ?? "app",
            _app_id: extra._app_id ?? (parts.length === 4 ? Buffer.from(parts[2], "base64url").toString("utf8") : undefined),
            _env: extra._env ?? (parts.length === 4 ? Buffer.from(parts[1], "base64url").toString("utf8") : undefined) });
        for (const key of ["_physical_identity", "_physical_entity_name", "_physical_entity_encoding", "_logical_entity_id", "_storage_scope", "_provider"] as const) {
            if (identity[key] !== expected[key]) throw pgError("PLACEMENT");
        }
    } catch { throw pgError("PLACEMENT"); }
}
function metadataDDL(schema: string) {
    const ns = (name: string) => pgNamespace(schema, name);
    return `CREATE TABLE ${ns("ep_store")} (singleton boolean PRIMARY KEY CHECK(singleton),store_id text NOT NULL,schema_version integer NOT NULL,inventory_sha256 text NOT NULL);
CREATE TABLE ${ns("ep_migrations")} (version integer PRIMARY KEY,checksum text NOT NULL);
CREATE TABLE ${ns("ep_entities")} (identity_hash text PRIMARY KEY,physical_identity text NOT NULL,definition_sha256 text NOT NULL,layout_sha256 text NOT NULL,table_name text NOT NULL UNIQUE,ddl_sha256 text NOT NULL,ddl_plan_sha256 text NOT NULL)`;
}
function migrationV2SQL(schema: string) {
    const ns = (name: string) => pgNamespace(schema, name);
    return [`ALTER TABLE ${ns("ep_migrations")} ADD COLUMN description text NOT NULL DEFAULT ''`,
        `INSERT INTO ${ns("ep_migrations")}(version,checksum,description) VALUES(2,$1,'metadata description')`,
        `UPDATE ${ns("ep_store")} SET schema_version=2 WHERE singleton=TRUE`];
}
function migrationV3SQL(schema: string, role: string) {
    const ns = (name: string) => pgNamespace(schema, name);
    return [`CREATE TABLE ${ns("ep_fence")} (singleton boolean PRIMARY KEY CHECK(singleton),store_id text NOT NULL,required boolean NOT NULL CHECK(required),owner_id uuid,epoch bigint NOT NULL CHECK(epoch>=0),lock_anchor boolean NOT NULL DEFAULT TRUE CHECK(lock_anchor),CHECK((epoch=0 AND owner_id IS NULL) OR (epoch>0 AND owner_id IS NOT NULL)))`,
        `INSERT INTO ${ns("ep_fence")} (singleton,store_id,required,owner_id,epoch) VALUES(TRUE,$1,TRUE,NULL,0)`,
        `GRANT SELECT,UPDATE(lock_anchor) ON ${ns("ep_fence")} TO ${quote(role)}`,
        `UPDATE ${ns("ep_store")} SET schema_version=3 WHERE singleton=TRUE`,
        `INSERT INTO ${ns("ep_migrations")}(version,checksum,description) VALUES(3,$1,$2)`];
}
// Hash the executed versioned SQL with a fixed namespace token; entity DDL has its own exact plan hash.
export const MIGRATION_CHECKSUMS = Object.freeze(["", digest(metadataDDL("_xpell_schema")), digest(canonicalJSON(migrationV2SQL("_xpell_schema"))),
    digest(canonicalJSON(migrationV3SQL("_xpell_schema", "_xpell_runtime_role"))), recoveryChecksum,
    digest(canonicalJSON([...trackingDDL(n=>pgNamespace("_xpell_schema",n)),recoveryDDL("_xpell_schema",true)[2]]))]);
export function postgresqlInventory(entities: PostgreSQLStoreEntity[]) {
    const names = physicalTableNames(entities.map(e => e._physical_identity));
    const layouts = entities.map(e => {
        assertPostgreSQLIdentity(e._definition, e._physical_identity);
        return layoutFor(e._definition, e._physical_identity._physical_identity, names.get(e._physical_identity._physical_identity));
    });
    if (!layouts.length || new Set(layouts.map(l => l._identity)).size !== layouts.length || new Set(layouts.map(l => l._table)).size !== layouts.length) throw pgError("SCHEMA_COLLISION");
    const inventory = layouts.map(l => ({ identity: l._identity, definition: l._definition_hash, layout: l._layout_hash }))
        .sort((a, b) => a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0);
    return { _layouts: layouts, _sha256: digest(canonicalJSON(inventory)) };
}

/** Generated identifiers only; values remain parameters in all record operations. */
export function recordDDL(schema: string, layout: PGLayout): string[] {
    const table = pgNamespace(schema, layout._table), guard = pgNamespace(schema, `g_${digest(layout._table).slice(0, 48)}`), unique = pgNamespace(schema, `u_${digest(layout._table).slice(0, 48)}`);
    const absent = quote(layout._absent), rowKey = quote(layout._row_key);
    const columns = layout._fields.map(f => {
        const col = quote(f._column), s = layout._schema[f._name], checks: string[] = [];
        if (f._type === "number") {
            checks.push(`(${col} > '-Infinity'::float8 AND ${col} < 'Infinity'::float8)`);
            for (const [key, op] of [["_min", ">="], ["_max", "<="]]) {
                if (s[key] != null) { const n = Number(s[key]); if (!Number.isFinite(n)) throw pgError("SCHEMA"); checks.push(`${col} ${op} ${n}`); }
            }
        }
        if (f._bounded_bytes) checks.push(`octet_length(${col}) <= ${f._bounded_bytes}`);
        if (f._sql === "JSONB") checks.push(`jsonb_typeof(${col}) = '${f._type}'`);
        // E2: only the field-level enum is a value constraint.
        if (s._enum && f._sql !== "JSONB" && f._type !== "hash") {
            if (!Array.isArray(s._enum) || !s._enum.length) throw pgError("SCHEMA");
            const values = s._enum.map((v: any) => {
                if (typeof v === "string") return literal(v) + `::${f._sql}`;
                if (typeof v === "number" && Number.isFinite(v) || typeof v === "boolean") return String(v) + `::${f._sql}`;
                throw pgError("SCHEMA_UNSUPPORTED");
            });
            checks.push(`${col} IN (${values.join(",")})`);
        }
        let defaultSQL = "";
        if (Object.hasOwn(s, "_default") && f._type !== "hash") {
            const value = projected(f, normalizeScalar(layout, f._name, s._default));
            defaultSQL = value === null ? " DEFAULT NULL" : " DEFAULT " + (typeof value === "string" ? literal(value) : String(value)) + `::${f._sql}`;
        }
        return `${col} ${f._sql}${f._sql === "TEXT" ? ' COLLATE "C"' : ""}${f._required ? " NOT NULL" : ""}${defaultSQL}${checks.length ? ` CHECK (${col} IS NULL OR (${checks.join(" AND ")}))` : ""}`;
    });
    const optional = layout._fields.filter(f => !f._required).map(f => literal(f._name));
    const missingChecks = layout._fields.filter(f => !f._required).map(f => `CHECK(NOT (${literal(f._name)}=ANY(${absent})) OR ${quote(f._column)} IS NULL)`);
    const digests = layout._fields.filter(f => f._digest).map(f => `${quote(f._digest!)} bytea CHECK(${quote(f._digest!)} IS NULL OR octet_length(${quote(f._digest!)})=32)`);
    const statements = [`CREATE TABLE ${table} (${rowKey} uuid PRIMARY KEY,${columns.join(",")},${absent} text[] COLLATE "C" NOT NULL DEFAULT '{}' CHECK(coalesce(array_ndims(${absent}),1)=1 AND array_position(${absent},NULL) IS NULL AND ${absent} <@ ARRAY[${optional.join(",")}]::text[])${missingChecks.length ? "," + missingChecks.join(",") : ""}${digests.length ? "," + digests.join(",") : ""})`];
    for (const f of layout._fields.filter(f => f._indexed)) {
        const index = quote(`i_${digest(layout._table + f._column).slice(0, 48)}`), col = quote(f._column);
        statements.push(`CREATE ${f._unique && !f._digest ? "UNIQUE " : ""}INDEX ${index} ON ${table} (${quote(f._digest ?? f._column)}) WHERE ${col} IS NOT NULL`);
    }
    const immutable = [`NEW.${rowKey} IS DISTINCT FROM OLD.${rowKey}`, ...layout._fields.filter(f => f._immutable).map(f => `NEW.${quote(f._column)} IS DISTINCT FROM OLD.${quote(f._column)} OR (${literal(f._name)}=ANY(NEW.${absent})) IS DISTINCT FROM (${literal(f._name)}=ANY(OLD.${absent}))`)].join(" OR ");
    const computed = layout._fields.filter(f => f._digest).map(f => `NEW.${quote(f._digest!)} := pg_catalog.sha256(pg_catalog.convert_to(NEW.${quote(f._column)},'UTF8'));`).join("\n");
    statements.push(`CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
BEGIN
 IF current_setting('transaction_isolation') <> 'serializable' OR current_setting('synchronous_commit') <> 'on' THEN
  RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='E_ENTITY_POSTGRESQL_WRITE_POLICY';
 END IF;
 ${layout._append_only ? "IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='E_ENTITY_APPEND_ONLY'; END IF;" : ""}
 ${immutable ? `IF TG_OP='UPDATE' AND (${immutable}) THEN RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='E_ENTITY_IMMUTABLE'; END IF;` : ""}
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 IF cardinality(NEW.${absent}) <> (SELECT count(DISTINCT n COLLATE "C") FROM unnest(NEW.${absent}) n) THEN
  RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='E_ENTITY_POSTGRESQL_RECORD';
 END IF;
 ${computed}
 RETURN NEW;
END $guard$`);
    statements.push(`CREATE TRIGGER ep_write_guard BEFORE INSERT OR UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${guard}()`);
    const checks = layout._fields.filter(f => f._unique && f._digest).map(f => {
        const c = quote(f._column), d = quote(f._digest!);
        return `IF NEW.${c} IS NOT NULL AND EXISTS(SELECT 1 FROM ${table} r WHERE r.${d}=NEW.${d} AND r.${c}=NEW.${c} AND r.${rowKey}<>NEW.${rowKey}) THEN RAISE EXCEPTION USING ERRCODE='23505', MESSAGE='E_ENTITY_POSTGRESQL_UNIQUE'; END IF;`;
    });
    statements.push(`CREATE FUNCTION ${unique}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $unique$ BEGIN ${checks.join("\n")} RETURN NEW; END $unique$`);
    statements.push(`CREATE CONSTRAINT TRIGGER ep_unique_guard AFTER INSERT OR UPDATE ON ${table} DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW EXECUTE FUNCTION ${unique}()`);
    return statements;
}

export async function fingerprint(client: PoolClient, schema: string, table: string) {
    return (await catalogFingerprints(client, schema, [table]))[0];
}

export async function verifyEntitySchema(client: PoolClient, namespace: (name: string) => string, layout: PGLayout) {
    const metadata = (await client.query(`SELECT identity_hash,physical_identity,definition_sha256,layout_sha256,table_name,ddl_sha256,ddl_plan_sha256,
        n.nspname, pg_has_role(current_user,c.relowner,'MEMBER') AS owner, has_table_privilege(current_user,c.oid,'TRUNCATE,TRIGGER') AS unsafe
        FROM ${namespace("ep_entities")} e JOIN pg_class c ON c.oid=to_regclass($2)
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE e.identity_hash=$1`, [digest(layout._identity), namespace(layout._table)])).rows;
    const m = metadata[0];
    if (metadata.length !== 1 || m.physical_identity !== layout._identity || m.definition_sha256 !== layout._definition_hash || m.layout_sha256 !== layout._layout_hash || m.table_name !== layout._table) throw pgError("SCHEMA_MISMATCH");
    if (m.owner || m.unsafe || await fingerprint(client, m.nspname, layout._table) !== m.ddl_sha256
        || digest(canonicalJSON(recordDDL(m.nspname, layout))) !== m.ddl_plan_sha256) throw pgError("SCHEMA_MISMATCH");
    const store = (await client.query(`SELECT store_id,schema_version,inventory_sha256,
        (SELECT json_agg(i ORDER BY i.identity COLLATE "C") FROM (
            SELECT physical_identity AS identity,definition_sha256 AS definition,layout_sha256 AS layout FROM ${namespace("ep_entities")}
        ) i) AS inventory FROM ${namespace("ep_store")} WHERE singleton=TRUE`)).rows[0];
    if (!store || !store.inventory) throw pgError("SCHEMA_MISMATCH");
    const all: { identity: string }[] = store.inventory;
    all.sort((a, b) => a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0);
    if (digest(canonicalJSON(all)) !== store.inventory_sha256) throw pgError("SCHEMA_MISMATCH");
    const ledger = (await client.query(`SELECT version,checksum FROM ${namespace("ep_migrations")} ORDER BY version`)).rows;
    if (ledger.length !== store.schema_version || ledger.some((m, i) => m.version !== i + 1 || m.checksum !== MIGRATION_CHECKSUMS[i + 1])) throw pgError("MIGRATION_MISMATCH");
    if (store.schema_version >= 3) await verifyFenceStructure(client, namespace, store.store_id);
    if (store.schema_version >= 4) await recoveryState(client, m.nspname, store.store_id);
}

async function verifyFenceStructure(client: PoolClient, ns: (name: string) => string, storeId: string) {
    const relation = ns("ep_fence");
    const ledger = (await client.query(`SELECT m.description,n.nspname,pg_has_role(current_user,c.relowner,'MEMBER') AS owner,
        has_table_privilege(current_user,c.oid,'INSERT,DELETE,TRUNCATE,TRIGGER') AS unsafe
        FROM ${ns("ep_migrations")} m JOIN pg_class c ON c.oid=to_regclass($1)
        JOIN pg_namespace n ON n.oid=c.relnamespace WHERE m.version=3`, [relation])).rows;
    const fence = ledger[0];
    if (ledger.length !== 1 || fence.owner || fence.unsafe ||
        fence.description !== "fence-v1:" + await fingerprint(client, fence.nspname, "ep_fence")) throw pgError("SCHEMA_MISMATCH");
    const privileges = (await client.query(`SELECT a.attname,has_column_privilege(current_user,a.attrelid,a.attnum,'SELECT') AS readable,has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') AS writable FROM pg_attribute a WHERE a.attrelid=to_regclass($1) AND a.attnum>0 AND NOT a.attisdropped`, [relation])).rows;
    if (privileges.length !== 6 || privileges.some(p => !p.readable || p.writable !== (p.attname === "lock_anchor"))) throw pgError("ROLE");
    const row = (await client.query(`SELECT store_id,required,owner_id,epoch::text AS epoch FROM ${relation} WHERE singleton=TRUE`)).rows;
    if (row.length !== 1 || row[0].store_id !== storeId || row[0].required !== true || !/^(0|[1-9]\d*)$/.test(row[0].epoch) ||
        BigInt(row[0].epoch) > 9223372036854775807n || (row[0].epoch === "0") !== (row[0].owner_id === null)) throw pgError("STORE_IDENTITY");
}

/** Fixed transaction-side consumer only. Production authority issuance is deferred to P3. */
export async function verifyPostgreSQLFence(client: PoolClient, ns: (name: string) => string, storeId: string,
    frame?: PostgreSQLUnitFence): Promise<EntityLocalUnitOwnership> {
    await verifyFenceStructure(client, ns, storeId);
    const meta=(await client.query(`SELECT schema_version FROM ${ns("ep_store")} WHERE singleton`)).rows[0];
    if(meta?.schema_version>=4) {
        const schema=(await client.query("SELECT n.nspname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.oid=to_regclass($1)",[ns("ep_store")])).rows[0]?.nspname;
        const state=await recoveryState(client,schema,storeId);
        if(!frame || frame._incarnation!==state.instance.incarnation || !["active","admitted",...(frame._read_only?["quarantined"]:[])].includes(state.instance.lifecycle))throw localUnitError("E_ENTITY_LOCAL_UNIT_FENCED");
    }
    const row = (await client.query(`SELECT store_id,required,owner_id,epoch::text AS epoch FROM ${ns("ep_fence")} WHERE singleton=TRUE FOR SHARE`)).rows[0];
    if (!frame || frame._revoked || frame._store_id !== storeId || row.store_id !== storeId || frame._owner_id !== row.owner_id ||
        !/^[1-9]\d*$/.test(frame._epoch) || frame._epoch !== row.epoch) throw localUnitError("E_ENTITY_LOCAL_UNIT_FENCED");
    return Object.freeze({ _mode: "epoch-v1", _owner_id: frame._owner_id, _epoch: frame._epoch });
}

export type PostgreSQLMaintenanceOptions = { _connection: PostgreSQLConnectionOptions; _runtime_role: string; _entities: PostgreSQLStoreEntity[] };
async function maintenance<T>(options: PostgreSQLMaintenanceOptions, action: (client: PoolClient) => Promise<T>) {
    safeIdentifier(options._runtime_role);
    const pool = new Pool({ ...poolConfiguration(options._connection), max: 1 });
    pool.on("error", () => {});
    let client: PoolClient | undefined, submitted = false;
    try {
        client = await pool.connect();
        const server = (await client.query("SELECT current_user AS role, r.rolsuper, current_setting('server_version_num') AS version,current_setting('server_encoding') AS encoding,current_setting('fsync') AS fsync,current_setting('full_page_writes') AS pages FROM pg_roles r WHERE r.rolname=current_user")).rows[0];
        if (server.rolsuper || server.role === options._runtime_role) throw pgError("ROLE");
        if (server.version !== "170012" || server.encoding !== "UTF8" || server.fsync !== "on" || server.pages !== "on") throw pgError("DURABILITY");
        await client.query("SELECT set_config('search_path','pg_catalog',false),set_config('TimeZone','UTC',false),set_config('synchronous_commit','on',false)");
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_database() || ':' || $1,0))", [options._connection._schema]);
        const result = await action(client);
        submitted = true; await client.query("COMMIT"); return result;
    } catch (error) {
        if (client && !submitted) { try { await client.query("ROLLBACK"); } catch {} }
        throw sanitizedPGError(error, submitted);
    } finally { client?.release(true); await pool.end(); }
}

/** Explicit native bootstrap only. Ordinary provider init never calls this API. */
export async function initializePostgreSQLStore(options: PostgreSQLMaintenanceOptions & { _authorize_empty_store: true }) {
    if (options._authorize_empty_store !== true) throw pgError("INITIALIZATION_AUTHORITY");
    poolConfiguration(options._connection); // Validate raw limits before JSON cloning can normalize invalid values.
    options = { ...options, _connection: JSON.parse(JSON.stringify(options._connection)) };
    const inventory = postgresqlInventory(options._entities), c = options._connection;
    if (inventory._sha256 !== c._expected_inventory_sha256 || (c._expected_schema_version ?? 1) !== 1) throw pgError("SCHEMA_MISMATCH");
    return maintenance(options, async client => {
        const role = (await client.query("SELECT current_user AS name, r.rolsuper FROM pg_roles r WHERE rolname=current_user")).rows[0];
        if (role.rolsuper || role.name === options._runtime_role) throw pgError("ROLE");
        const runtimeRoleState = (await client.query("SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,pg_has_role(rolname,current_user,'MEMBER') AS owner_member FROM pg_roles WHERE rolname=$1", [options._runtime_role])).rows[0];
        if (!runtimeRoleState || Object.values(runtimeRoleState).some(Boolean)) throw pgError("ROLE");
        const existing = (await client.query("SELECT 1 FROM pg_namespace WHERE nspname=$1", [c._schema])).rowCount;
        const objects = (await client.query("SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%' LIMIT 1")).rowCount;
        const otherObjects = (await client.query("SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('public','pg_catalog','information_schema','pg_toast') AND nspname NOT LIKE 'pg_temp%' AND nspname NOT LIKE 'pg_toast_temp%') OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public') OR EXISTS(SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE n.nspname='public') OR EXISTS(SELECT 1 FROM pg_extension WHERE extname<>'plpgsql') AS nonempty")).rows[0].nonempty;
        if (existing || objects || otherObjects) throw pgError("TARGET_NOT_EMPTY");
        const ns = (name: string) => pgNamespace(c._schema, name), runtimeRole = quote(options._runtime_role);
        await client.query(`CREATE SCHEMA ${quote(c._schema)}; REVOKE ALL ON SCHEMA ${quote(c._schema)} FROM PUBLIC; GRANT USAGE ON SCHEMA ${quote(c._schema)} TO ${runtimeRole}`);
        await client.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${quote(c._database)} FROM PUBLIC,${runtimeRole}`);
        await client.query(metadataDDL(c._schema));
        for (const l of inventory._layouts) {
            for (const sql of recordDDL(c._schema, l)) await client.query(sql);
            await client.query(`INSERT INTO ${ns("ep_entities")} VALUES($1,$2,$3,$4,$5,$6,$7)`, [digest(l._identity), l._identity, l._definition_hash, l._layout_hash, l._table, await fingerprint(client, c._schema, l._table), digest(canonicalJSON(recordDDL(c._schema, l)))]);
            await client.query(`GRANT SELECT,INSERT${l._append_only ? "" : ",UPDATE,DELETE"} ON ${ns(l._table)} TO ${runtimeRole}`);
        }
        await client.query(`INSERT INTO ${ns("ep_store")} VALUES(TRUE,$1,1,$2)`, [c._expected_store_id, inventory._sha256]);
        await client.query(`INSERT INTO ${ns("ep_migrations")} VALUES(1,$1)`, [MIGRATION_CHECKSUMS[1]]);
        for (const name of ["ep_store", "ep_migrations", "ep_entities"]) await client.query(`GRANT SELECT ON ${ns(name)} TO ${runtimeRole}`);
        await client.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${quote(c._schema)} FROM PUBLIC; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${quote(c._schema)} TO ${runtimeRole}`);
        return { _store_id: c._expected_store_id, _schema_version: 1 as const, _inventory_sha256: inventory._sha256 };
    });
}

/** Explicit role prerequisite only: no v3 DDL/checksum or runtime grant changes. */
const restoredRoleProvisioning = new WeakSet<object>();
export async function provisionPostgreSQLOwnerRole(options: PostgreSQLMaintenanceOptions & { _owner_role: string; _authorize_owner_role: true }) {
    if (options._authorize_owner_role !== true || ![3,4,5].includes(options._connection._expected_schema_version ?? 1) ||
        options._owner_role === options._runtime_role) throw pgError("ROLE");
    safeIdentifier(options._owner_role);
    const c = options._connection, inventory = postgresqlInventory(options._entities);
    if (inventory._sha256 !== c._expected_inventory_sha256) throw pgError("SCHEMA_MISMATCH");
    return maintenance(options, async client => {
        const ns = (name: string) => pgNamespace(c._schema, name), role = quote(options._owner_role);
        const r = (await client.query("SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,pg_has_role(rolname,current_user,'MEMBER') AS owner_member FROM pg_roles WHERE rolname=$1", [options._owner_role])).rows;
        if (r.length !== 1 || Object.values(r[0]).some(Boolean)) throw pgError("ROLE");
        const store = (await client.query(`SELECT store_id,schema_version,inventory_sha256 FROM ${ns("ep_store")} WHERE singleton=TRUE`)).rows;
        if (store.length !== 1 || store[0].store_id !== c._expected_store_id || store[0].schema_version !== c._expected_schema_version ||
            store[0].inventory_sha256 !== inventory._sha256) throw pgError("STORE_IDENTITY");
        const epoch=(await client.query(`SELECT epoch::text AS epoch FROM ${ns("ep_fence")} WHERE singleton FOR UPDATE`)).rows;
        // An initialized source can never regain issuance through prerequisite repair.
        // A separate one-shot genuine empty-target restore is the sole scoped exception.
        if(epoch.length!==1 || epoch[0].epoch!=="0" && !restoredRoleProvisioning.has(options))throw pgError("SOURCE_RETIREMENT");
        const migrations = (await client.query(`SELECT version,checksum,description FROM ${ns("ep_migrations")} ORDER BY version`)).rows;
        if (migrations.length !== c._expected_schema_version || migrations.some((m, i) => m.version !== i + 1 || m.checksum !== MIGRATION_CHECKSUMS[i + 1]) ||
            migrations[2].description !== "fence-v1:" + await fingerprint(client, c._schema, "ep_fence")) throw pgError("SCHEMA_MISMATCH");
        const unsafe = (await client.query(`SELECT EXISTS(SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
            WHERE n.nspname=$1 AND t.relkind='r' AND t.relname<>'ep_fence' AND
            (pg_has_role($2,t.relowner,'MEMBER') OR has_table_privilege($2,t.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
            OR has_any_column_privilege($2,t.oid,'INSERT,UPDATE'))) AS unsafe`, [c._schema, options._owner_role])).rows[0];
        if (unsafe.unsafe) throw pgError("ROLE");
        await client.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${quote(c._database)} FROM ${role}; GRANT CONNECT ON DATABASE ${quote(c._database)} TO ${role}`);
        await client.query(`GRANT USAGE ON SCHEMA ${quote(c._schema)} TO ${role}`);
        for (const table of ["ep_store", "ep_migrations", "ep_entities", "ep_fence", ...((c._expected_schema_version??0)>=4?RECOVERY_TABLES:[]),...(c._expected_schema_version===5?["ep_change"]:[])]) await client.query(`GRANT SELECT ON ${ns(table)} TO ${role}`);
        await client.query(`GRANT UPDATE(owner_id,epoch,lock_anchor) ON ${ns("ep_fence")} TO ${role}`);
        return { _store_id: c._expected_store_id, _owner_role: options._owner_role, _schema_version: c._expected_schema_version! };
    });
}

/** Explicit read-only native dump role; never called during ordinary startup. */
export async function provisionPostgreSQLBackupRole(options: PostgreSQLMaintenanceOptions & { _backup_role:string; _authorize_backup_role:true }) {
    if (options._authorize_backup_role !== true || options._backup_role === options._runtime_role) throw pgError("ROLE");
    safeIdentifier(options._backup_role);
    return maintenance(options,async client => {
        const role=quote(options._backup_role), c=options._connection;
        const rows=(await client.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
            pg_has_role(rolname,current_user,'MEMBER') AS member FROM pg_roles WHERE rolname=$1`,[options._backup_role])).rows;
        if(rows.length!==1 || Object.values(rows[0]).some(Boolean))throw pgError("ROLE");
        const tables=["ep_store","ep_migrations","ep_entities","ep_fence",...((c._expected_schema_version??0)>=4?RECOVERY_TABLES:[]),...(c._expected_schema_version===5?["ep_change"]:[]),...postgresqlInventory(options._entities)._layouts.map(l=>l._table)];
        for(const table of tables) {
            const relation=pgNamespace(c._schema,table);
            if((await client.query(`SELECT has_table_privilege($1,to_regclass($2),'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
                OR has_any_column_privilege($1,to_regclass($2),'INSERT,UPDATE') AS unsafe`,[options._backup_role,relation])).rows[0].unsafe)throw pgError("ROLE");
        }
        await client.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${quote(c._database)} FROM ${role}; GRANT CONNECT ON DATABASE ${quote(c._database)} TO ${role}`);
        await client.query(`GRANT USAGE ON SCHEMA ${quote(c._schema)} TO ${role}`);
        for(const table of tables)await client.query(`GRANT SELECT ON ${pgNamespace(c._schema,table)} TO ${role}`);
        return {_store_id:c._expected_store_id,_backup_role:options._backup_role};
    });
}

/** Reapply reviewed grants only to a genuine, just-restored empty-target operation.
 * It cannot issue permissions for an original retired source or deserialize authority.
 */
export async function provisionPostgreSQLRestoredRoles(options: PostgreSQLMaintenanceOptions & {
    _restore:object; _owner_role:string; _backup_role:string; _authorize_restored_roles:true; _origin?:PostgreSQLRestoreOrigin
}) {
    if(options._authorize_restored_roles!==true)throw pgError("RESTORE_AUTHORITY");
    const {consumeNativePostgreSQLRestore}=await import("./PostgreSQLNativeBackup.js");
    const nativeReceipt=consumeNativePostgreSQLRestore(options._restore,options._connection);
    if((options._connection._expected_schema_version??0)>=4)return prepareRecoveryRoles(options,nativeReceipt);
    const inventory=postgresqlInventory(options._entities), c=options._connection;
    if(inventory._sha256!==c._expected_inventory_sha256 || c._expected_schema_version!==3)throw pgError("SCHEMA_MISMATCH");
    await maintenance(options,async client=>{
        const meta=(await client.query(`SELECT store_id,schema_version,inventory_sha256 FROM ${pgNamespace(c._schema,"ep_store")} WHERE singleton`)).rows;
        const ledger=(await client.query(`SELECT version,checksum,description FROM ${pgNamespace(c._schema,"ep_migrations")} ORDER BY version`)).rows;
        if(meta.length!==1||meta[0].store_id!==c._expected_store_id||meta[0].schema_version!==3||meta[0].inventory_sha256!==inventory._sha256||
            ledger.length!==3||ledger.some((r,i)=>r.version!==i+1||r.checksum!==MIGRATION_CHECKSUMS[i+1])||
            ledger[2].description!=="fence-v1:"+await fingerprint(client,c._schema,"ep_fence"))throw pgError("SCHEMA_MISMATCH");
        const role=quote(options._runtime_role);
        const r=(await client.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
            pg_has_role(rolname,current_user,'MEMBER') AS member FROM pg_roles WHERE rolname=$1`,[options._runtime_role])).rows;
        if(r.length!==1||Object.values(r[0]).some(Boolean))throw pgError("ROLE");
        await client.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${quote(c._database)} FROM PUBLIC,${role}; GRANT CONNECT ON DATABASE ${quote(c._database)} TO ${role}`);
        await client.query(`REVOKE ALL ON SCHEMA ${quote(c._schema)} FROM PUBLIC`);
        await client.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${quote(c._schema)} FROM PUBLIC; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${quote(c._schema)} TO ${role}`);
        await client.query(`GRANT USAGE ON SCHEMA ${quote(c._schema)} TO ${role}`);
        for(const table of ["ep_store","ep_migrations","ep_entities","ep_fence"])await client.query(`GRANT SELECT ON ${pgNamespace(c._schema,table)} TO ${role}`);
        await client.query(`GRANT UPDATE(lock_anchor) ON ${pgNamespace(c._schema,"ep_fence")} TO ${role}`);
        for(const l of inventory._layouts) {
            const m=(await client.query(`SELECT * FROM ${pgNamespace(c._schema,"ep_entities")} WHERE identity_hash=$1`,[digest(l._identity)])).rows;
            if(m.length!==1||m[0].physical_identity!==l._identity||m[0].definition_sha256!==l._definition_hash||
                m[0].layout_sha256!==l._layout_hash||m[0].table_name!==l._table||m[0].ddl_sha256!==await fingerprint(client,c._schema,l._table)||
                m[0].ddl_plan_sha256!==digest(canonicalJSON(recordDDL(c._schema,l))))throw pgError("SCHEMA_MISMATCH");
            await client.query(`GRANT SELECT,INSERT${l._append_only ? "" : ",UPDATE,DELETE"} ON ${pgNamespace(c._schema,l._table)} TO ${role}`);
        }
    });
    const ownerOptions={...options,_authorize_owner_role:true as const};
    restoredRoleProvisioning.add(ownerOptions);
    try{await provisionPostgreSQLOwnerRole(ownerOptions);}finally{restoredRoleProvisioning.delete(ownerOptions);}
    await provisionPostgreSQLBackupRole({...options,_authorize_backup_role:true});
    return {_store_id:c._expected_store_id,_state:"roles-provisioned-pending-qualification" as const};
}

type RecoveryMigration={_from_version:3;_to_version:4;_authorize_recovery_migration:true;_owner_role:string;_owner?:PostgreSQLStoreOwner;_pause?:PostgreSQLWritePause};
type PostgreSQLMigrationResult<V extends 2 | 3 | 4> = { _store_id: string; _schema_version: V; _inventory_sha256: string };
export function migratePostgreSQLStore(options: PostgreSQLMaintenanceOptions & { _from_version: 1; _to_version: 2 }): Promise<PostgreSQLMigrationResult<2>>;
export function migratePostgreSQLStore(options: PostgreSQLMaintenanceOptions & { _from_version: 2; _to_version: 3 }): Promise<PostgreSQLMigrationResult<3>>;
export function migratePostgreSQLStore(options: PostgreSQLMaintenanceOptions & RecoveryMigration): Promise<PostgreSQLMigrationResult<4>>;
/** Reviewed metadata-only upgrades; no caller-authored SQL or implicit downgrade. */
export async function migratePostgreSQLStore(options: PostgreSQLMaintenanceOptions & ({ _from_version: 1; _to_version: 2 } | { _from_version: 2; _to_version: 3 } | RecoveryMigration)) {
    if(options._from_version===3&&options._to_version===4)return migrateRecoveryStore(options);
    if (!(options._from_version === 1 && options._to_version === 2 || options._from_version === 2 && options._to_version === 3)) throw pgError("MIGRATION_UNSUPPORTED");
    poolConfiguration(options._connection);
    options = { ...options, _connection: JSON.parse(JSON.stringify(options._connection)) };
    const c = options._connection, inventory = postgresqlInventory(options._entities);
    return maintenance(options, async client => {
        const ns = (name: string) => pgNamespace(c._schema, name);
        const meta = (await client.query(`SELECT * FROM ${ns("ep_store")} WHERE singleton=TRUE FOR UPDATE`)).rows[0];
        const ledger = (await client.query(`SELECT * FROM ${ns("ep_migrations")} ORDER BY version`)).rows;
        if (!meta || meta.store_id !== c._expected_store_id || meta.schema_version !== options._from_version || meta.inventory_sha256 !== inventory._sha256
            || c._expected_inventory_sha256 !== inventory._sha256 || ledger.length !== options._from_version || ledger.some((m, i) => m.version !== i + 1 || m.checksum !== MIGRATION_CHECKSUMS[i + 1])
            || options._from_version === 2 && c._expected_schema_version !== 2) throw pgError("MIGRATION_MISMATCH");
        for (const l of inventory._layouts) {
            const row = (await client.query(`SELECT * FROM ${ns("ep_entities")} WHERE identity_hash=$1`, [digest(l._identity)])).rows[0];
            if (!row || row.physical_identity !== l._identity || row.definition_sha256 !== l._definition_hash || row.layout_sha256 !== l._layout_hash || row.ddl_sha256 !== await fingerprint(client, c._schema, l._table)
                || row.ddl_plan_sha256 !== digest(canonicalJSON(recordDDL(c._schema, l)))) throw pgError("SCHEMA_MISMATCH");
        }
        if (options._to_version === 2) {
            for (const sql of migrationV2SQL(c._schema)) await client.query(sql, sql.includes("$1") ? [MIGRATION_CHECKSUMS[2]] : undefined);
        } else {
            const sql = migrationV3SQL(c._schema, options._runtime_role);
            await client.query(sql[0]); await client.query(sql[1], [c._expected_store_id]);
            await client.query(sql[2]); await client.query(sql[3]);
            await client.query(sql[4], [MIGRATION_CHECKSUMS[3], "fence-v1:" + await fingerprint(client, c._schema, "ep_fence")]);
        }
        return { _store_id: c._expected_store_id, _schema_version: options._to_version, _inventory_sha256: inventory._sha256 };
    });
}

async function migrateRecoveryStore(options: PostgreSQLMaintenanceOptions & RecoveryMigration) {
    const c=options._connection;
    if(options._authorize_recovery_migration!==true || c._expected_schema_version!==3)throw pgError("INITIALIZATION_AUTHORITY");
    safeIdentifier(options._owner_role);
    const sourceState=options._owner&&options._pause?assertPostgreSQLPause(options._pause,options._owner,c):undefined;
    let committed=false;
    try {
        const result=await maintenance(options,async client=>{
            const ns=(n:string)=>pgNamespace(c._schema,n),inventory=postgresqlInventory(options._entities);
            const meta=(await client.query(`SELECT * FROM ${ns("ep_store")} WHERE singleton FOR UPDATE`)).rows;
            const ledger=(await client.query(`SELECT * FROM ${ns("ep_migrations")} ORDER BY version`)).rows;
            if(meta.length!==1||meta[0].schema_version!==3||meta[0].store_id!==c._expected_store_id||meta[0].inventory_sha256!==inventory._sha256||
                inventory._sha256!==c._expected_inventory_sha256||ledger.length!==3||ledger.some((m,i)=>m.version!==i+1||m.checksum!==MIGRATION_CHECKSUMS[i+1])||
                ledger[2].description!=="fence-v1:"+await fingerprint(client,c._schema,"ep_fence"))throw pgError("MIGRATION_MISMATCH");
            const epoch=(await client.query(`SELECT owner_id,epoch::text AS epoch FROM ${ns("ep_fence")} WHERE singleton FOR UPDATE`)).rows;
            if(epoch.length!==1)throw pgError("STORE_IDENTITY");
            if(epoch[0].epoch!=="0") {
                if(!options._owner||!options._pause)throw pgError("INITIALIZATION_AUTHORITY");
                assertPostgreSQLPause(options._pause,options._owner,c);await options._owner.probe();
                if(options._owner._ownership._mode!=="epoch-v1"||options._owner._ownership._epoch!==epoch[0].epoch||options._owner._ownership._owner_id!==epoch[0].owner_id)throw pgError("SOURCE_RETIREMENT");
            } else {
                const {createHash}=await import("node:crypto");
                const key=createHash("sha256").update("xpell-business-store-owner-v1\0"+c._expected_store_id.toLowerCase()).digest().readBigInt64BE();
                if(!(await client.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",[key.toString()])).rows[0].acquired)throw pgError("OWNER_BUSY");
            }
            for(const l of inventory._layouts) {
                const row=(await client.query(`SELECT * FROM ${ns("ep_entities")} WHERE identity_hash=$1`,[digest(l._identity)])).rows;
                if(row.length!==1||row[0].physical_identity!==l._identity||row[0].definition_sha256!==l._definition_hash||row[0].layout_sha256!==l._layout_hash||
                    row[0].ddl_sha256!==await fingerprint(client,c._schema,l._table)||row[0].ddl_plan_sha256!==digest(canonicalJSON(recordDDL(c._schema,l))))throw pgError("SCHEMA_MISMATCH");
            }
            for(const role of [options._runtime_role,options._owner_role]) {
                const r=(await client.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,
                    EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid) AS member FROM pg_roles r WHERE rolname=$1`,[role])).rows;
                if(r.length!==1||Object.values(r[0]).some(Boolean))throw pgError("ROLE");
            }
            const incarnation=randomUUID();
            for(const sql of recoveryDDL(c._schema))await client.query(sql);
            await client.query(`INSERT INTO ${ns("ep_store_instance")} VALUES(TRUE,$1,$2,'active',NULL)`,[c._expected_store_id,incarnation]);
            await client.query(`INSERT INTO ${ns("ep_restore_admission")} VALUES(TRUE,$1,$2,NULL,NULL,NULL,NULL)`,[c._expected_store_id,incarnation]);
            await client.query(`INSERT INTO ${ns("ep_migrations")} VALUES(4,$1,$2)`,[MIGRATION_CHECKSUMS[4],await recoveryDescription(client,c._schema)]);
            await client.query(`UPDATE ${ns("ep_store")} SET schema_version=4 WHERE singleton`);
            for(const table of RECOVERY_TABLES)for(const role of [options._runtime_role,options._owner_role])await client.query(`GRANT SELECT ON ${ns(table)} TO ${quote(role)}`);
            for(const name of ["ep_instance_guard","ep_admission_guard"])await client.query(`REVOKE ALL ON FUNCTION ${ns(name)}() FROM PUBLIC; GRANT EXECUTE ON FUNCTION ${ns(name)}() TO ${quote(options._runtime_role)}`);
            return {_store_id:c._expected_store_id,_schema_version:4 as const,_inventory_sha256:inventory._sha256};
        });
        committed=true;return result;
    } catch(error:any) {if(error?._code==="E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN")committed=true;throw error;}
    // Ownership may itself be lost after COMMIT. Cleanup must never replace an
    // uncertain migration result with a new pause/assertion failure.
    finally {if(committed)sourceState?.revoke();}
}

/** Metadata verification role: no business reads, selection or write authority. */
export async function provisionPostgreSQLVerificationRole(options: PostgreSQLMaintenanceOptions & {_verification_role:string;_authorize_verification_role:true}) {
    if(options._authorize_verification_role!==true||(options._connection._expected_schema_version??0)<4||options._verification_role===options._runtime_role)throw pgError("ROLE");
    safeIdentifier(options._verification_role);
    return maintenance(options,async client=>{
        const c=options._connection,role=quote(options._verification_role);
        await recoveryState(client,c._schema,c._expected_store_id);
        const r=(await client.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS member FROM pg_roles r WHERE rolname=$1`,[options._verification_role])).rows;
        if(r.length!==1||Object.values(r[0]).some(Boolean))throw pgError("ROLE");
        const unsafe=(await client.query(`SELECT EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relkind='r' AND
            (pg_has_role($2,c.relowner,'MEMBER') OR has_table_privilege($2,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') OR has_any_column_privilege($2,c.oid,'INSERT,UPDATE,REFERENCES'))) AS unsafe`,[c._schema,options._verification_role])).rows[0];
        if(unsafe.unsafe)throw pgError("ROLE");
        await client.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${quote(c._database)} FROM ${role}; GRANT CONNECT ON DATABASE ${quote(c._database)} TO ${role}; GRANT USAGE ON SCHEMA ${quote(c._schema)} TO ${role}`);
        for(const t of ["ep_store","ep_migrations","ep_entities","ep_fence",...RECOVERY_TABLES])await client.query(`GRANT SELECT ON ${pgNamespace(c._schema,t)} TO ${role}`);
        return {_store_id:c._expected_store_id,_verification_role:options._verification_role};
    });
}

async function prepareRecoveryRoles(options: PostgreSQLMaintenanceOptions & {_owner_role:string;_backup_role:string;_origin?:PostgreSQLRestoreOrigin},receipt:{_archive_sha256:string}) {
    const c=options._connection,origin=options._origin;
    if(!origin||origin._archive_sha256!==receipt._archive_sha256||!origin._source._incarnation||postgresqlInventory(options._entities)._sha256!==c._expected_inventory_sha256)throw pgError("RESTORE_AUTHORITY");
    await maintenance(options,async client=>{
        const ns=(n:string)=>pgNamespace(c._schema,n),state=await recoveryState(client,c._schema,c._expected_store_id);
        const fence=(await client.query(`SELECT owner_id,epoch::text AS epoch FROM ${ns("ep_fence")} WHERE singleton FOR UPDATE`)).rows[0];
        if(!(state.instance.lifecycle==="active" || c._expected_schema_version===5 && state.instance.lifecycle==="admitted")||state.instance.incarnation!==origin._source._incarnation||fence?.owner_id!==origin._source._owner_id||fence?.epoch!==origin._source._epoch||
            origin._source._store_id!==c._expected_store_id||origin._source._inventory_sha256!==c._expected_inventory_sha256||!/^[-a-f0-9]{36}$/.test(origin._backup_id))throw pgError("RESTORE_AUTHORITY");
        const role=quote(safeIdentifier(options._runtime_role));
        await client.query(`REVOKE CREATE,TEMPORARY ON DATABASE ${quote(c._database)} FROM PUBLIC,${role}; GRANT CONNECT ON DATABASE ${quote(c._database)} TO ${role}`);
        await client.query(`REVOKE ALL ON SCHEMA ${quote(c._schema)} FROM PUBLIC; GRANT USAGE ON SCHEMA ${quote(c._schema)} TO ${role}`);
        await client.query(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA ${quote(c._schema)} FROM PUBLIC; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${quote(c._schema)} TO ${role}`);
        for(const table of ["ep_store","ep_migrations","ep_entities","ep_fence",...RECOVERY_TABLES,...(c._expected_schema_version===5?["ep_change"]:[]),...postgresqlInventory(options._entities)._layouts.map(l=>l._table)])await client.query(`GRANT SELECT ON ${ns(table)} TO ${role}`);
        await client.query(`GRANT UPDATE(lock_anchor) ON ${ns("ep_fence")} TO ${role}`);
        const meta=(await client.query(`SELECT schema_version,store_id,inventory_sha256 FROM ${ns("ep_store")} WHERE singleton FOR UPDATE`)).rows[0];
        if(meta?.schema_version!==c._expected_schema_version || meta.store_id!==c._expected_store_id ||
            meta.inventory_sha256!==c._expected_inventory_sha256)throw pgError("RESTORE_AUTHORITY");
        if(c._expected_schema_version===5) {
            await checkTrackingLayout(client,c._schema,options._runtime_role,true);
            // Copied coverage cannot establish continuity on this physical target.
            await client.query(`UPDATE ${ns("ep_store")} SET coverage=NULL WHERE singleton`);
            await client.query(`DELETE FROM ${ns("ep_change")}`);
        }
        const incarnation=randomUUID();
        await client.query("SELECT set_config('xpell.empty_restore','v4',true)");
        await client.query(`UPDATE ${ns("ep_store_instance")} SET incarnation=$1,lifecycle='quarantined',origin=$2 WHERE singleton`,[incarnation,canonicalJSON(origin)]);
        await client.query(`UPDATE ${ns("ep_restore_admission")} SET source_incarnation=$1,source_anchor=NULL,retirement_epoch=NULL,selected_target=NULL,selection_provenance=NULL WHERE singleton`,[incarnation]);
    });
    const ownerOptions={...options,_authorize_owner_role:true as const};restoredRoleProvisioning.add(ownerOptions);
    try{await provisionPostgreSQLOwnerRole(ownerOptions);}finally{restoredRoleProvisioning.delete(ownerOptions);}
    await provisionPostgreSQLBackupRole({...options,_authorize_backup_role:true});
    return {_store_id:c._expected_store_id,_state:"read-only-quarantine" as const};
}

/** Explicit maintenance only, after native canonical-source selection. */
export async function admitPostgreSQLRestoredTarget(options: PostgreSQLMaintenanceOptions & {_admission:object;_authorize_target_admission:true}) {
    if(options._authorize_target_admission!==true||(options._connection._expected_schema_version??0)<4)throw pgError("RESTORE_AUTHORITY");
    safeIdentifier(options._runtime_role);
    if(postgresqlInventory(options._entities)._sha256!==options._connection._expected_inventory_sha256)throw pgError("SCHEMA_MISMATCH");
    const {assertNativeTargetAdmission}=await import("./PostgreSQLSourceRetirement.js");
    await assertNativeTargetAdmission(options._admission,options._connection,options._runtime_role);
    return maintenance(options,async client=>{
        const c=options._connection,ns=(n:string)=>pgNamespace(c._schema,n);
        await client.query(`SELECT singleton FROM ${ns("ep_fence")} WHERE singleton FOR UPDATE`);
        await assertNativeTargetAdmission(options._admission,c,options._runtime_role);
        const state=await recoveryState(client,c._schema,c._expected_store_id);
        if(!["quarantined","admitted"].includes(state.instance.lifecycle))throw pgError("RESTORE_ADMISSION");
        const role=(await client.query(`SELECT r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
            EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.roleid=r.oid OR m.member=r.oid) AS member,
            has_database_privilege(r.oid,current_database(),'CREATE,TEMP') AS dbcreate,has_schema_privilege(r.oid,$2,'CREATE') AS ddl
            FROM pg_roles r WHERE rolname=$1`,[options._runtime_role,c._schema])).rows;
        if(role.length!==1||Object.values(role[0]).some(Boolean))throw pgError("ROLE");
        const fencePrivileges=(await client.query(`SELECT a.attname,has_column_privilege($1,a.attrelid,a.attnum,'SELECT') AS readable,
            has_column_privilege($1,a.attrelid,a.attnum,'UPDATE') AS writable FROM pg_attribute a
            WHERE a.attrelid=to_regclass($2) AND a.attnum>0 AND NOT a.attisdropped`,[options._runtime_role,ns("ep_fence")])).rows;
        if(fencePrivileges.length!==6||fencePrivileges.some(p=>!p.readable||p.writable!==(p.attname==="lock_anchor")))throw pgError("ROLE");
        if(state.instance.lifecycle==="quarantined") {
            if(c._expected_schema_version===5) {
                await checkTrackingLayout(client,c._schema,options._runtime_role,true);
                const empty=await client.query(`SELECT coverage IS NULL AND NOT EXISTS(SELECT FROM ${ns("ep_change")}) AS ok
                    FROM ${ns("ep_store")} WHERE singleton`);
                if(empty.rows[0]?.ok!==true)throw pgError("RESTORE_ADMISSION");
                await client.query(`GRANT INSERT,UPDATE(stamp) ON ${ns("ep_change")} TO ${quote(options._runtime_role)}`);
            }
            for(const l of postgresqlInventory(options._entities)._layouts) {
                const m=(await client.query(`SELECT * FROM ${ns("ep_entities")} WHERE identity_hash=$1`,[digest(l._identity)])).rows[0];
                if(!m||m.ddl_sha256!==await fingerprint(client,c._schema,l._table)||m.ddl_plan_sha256!==digest(canonicalJSON(recordDDL(c._schema,l))))throw pgError("SCHEMA_MISMATCH");
                await client.query(`GRANT INSERT${l._append_only?"":",UPDATE,DELETE"} ON ${ns(l._table)} TO ${quote(options._runtime_role)}`);
            }
            await client.query(`UPDATE ${ns("ep_store_instance")} SET lifecycle='admitted' WHERE singleton`);
        }
        return {_store_id:c._expected_store_id,_state:"admitted" as const};
    });
}
/** Offline loopback experiment. Never migrate while the native writer key is held. */
export async function migrateTrackedStore(options: PostgreSQLMaintenanceOptions & {
    _authorize_tracking: true; _tracking: PostgreSQLTracking; _owner_role: string
}) {
    const c=options._connection, ns=(n:string)=>pgNamespace(c._schema,n);
    if (options._authorize_tracking!==true || c._expected_schema_version!==4 || c._tls._mode!=="isolated-loopback")
        throw pgError("INITIALIZATION_AUTHORITY");
    safeIdentifier(options._owner_role);
    const tracking=structuredClone(options._tracking), inventory=postgresqlInventory(options._entities);
    checkTracking(tracking,inventory._layouts.map(l=>l._definition._id));
    for (const l of inventory._layouts) {
        const route=tracking._routes.find(r=>r._entity===l._definition._id)!;
        if (route._domains.some(d=>d._field && d._field!=="_id" && !Object.hasOwn(l._schema,d._field)))
            throw pgError("PLACEMENT");
    }
    return maintenance(options,async client=>{
        const {createHash}=await import("node:crypto");
        const key=createHash("sha256").update("xpell-business-store-owner-v1\0"+c._expected_store_id.toLowerCase()).digest().readBigInt64BE();
        if (!(await client.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS acquired",[key.toString()])).rows[0].acquired)
            throw pgError("OWNER_BUSY");
        const meta=(await client.query(`SELECT * FROM ${ns("ep_store")} WHERE singleton FOR UPDATE`)).rows[0];
        const ledger=(await client.query(`SELECT * FROM ${ns("ep_migrations")} ORDER BY version`)).rows;
        if (!meta || meta.schema_version!==4 || meta.store_id!==c._expected_store_id ||
            meta.inventory_sha256!==inventory._sha256 || inventory._sha256!==c._expected_inventory_sha256 ||
            ledger.length!==4 || ledger.some((m,i)=>m.version!==i+1||m.checksum!==MIGRATION_CHECKSUMS[i+1]) ||
            ledger[2].description!=="fence-v1:"+await fingerprint(client,c._schema,"ep_fence") ||
            (await recoveryState(client,c._schema,c._expected_store_id)).instance.lifecycle!=="active") throw pgError("MIGRATION_MISMATCH");
        for (const l of inventory._layouts) {
            const row=(await client.query(`SELECT * FROM ${ns("ep_entities")} WHERE identity_hash=$1`,[digest(l._identity)])).rows[0];
            if (!row || row.physical_identity!==l._identity || row.definition_sha256!==l._definition_hash ||
                row.layout_sha256!==l._layout_hash || row.ddl_sha256!==await fingerprint(client,c._schema,l._table) ||
                row.ddl_plan_sha256!==digest(canonicalJSON(recordDDL(c._schema,l)))) throw pgError("SCHEMA_MISMATCH");
        }
        // Validate the complete old image inside this migration. No NOT VALID window.
        // A duplicate, orphan or invalid projection rolls back DDL and the ledger together.
        if (tracking._integrity) {
            const plan=integrityPlan(c._schema,inventory._layouts,tracking._integrity);
            for(const sql of plan.ddl) await client.query(sql);
            for(const l of inventory._layouts) {
                const hash=await fingerprint(client,c._schema,l._table);
                await client.query(`UPDATE ${ns("ep_entities")} SET ddl_sha256=$1 WHERE identity_hash=$2`,[hash,digest(l._identity)]);
            }
        }
        // Preserve the v4 ledger. Only v5 allows an admitted writer to hand off again.
        await client.query(recoveryDDL(c._schema,true)[2]);
        for (const sql of trackingDDL(ns)) await client.query(sql);
        await client.query(`GRANT SELECT,INSERT,UPDATE(stamp) ON ${ns("ep_change")} TO ${quote(options._runtime_role)}`);
        await client.query(`GRANT SELECT ON ${ns("ep_change")} TO ${quote(options._owner_role)}`);
        await client.query(`INSERT INTO ${ns("ep_migrations")} VALUES(5,$1,$2)`,
            [MIGRATION_CHECKSUMS[5],await trackingDescription(client,c._schema,tracking)]);
        await client.query(`UPDATE ${ns("ep_store")} SET schema_version=5 WHERE singleton`);
        await checkTrackingLayout(client,c._schema,options._runtime_role);
    });
}

type TrackingPause = {
    _entities?:PostgreSQLStoreEntity[];
    _owner: PostgreSQLStoreOwner; _pause: PostgreSQLWritePause;
    _connection: PostgreSQLConnectionOptions; _tracking: PostgreSQLTracking; _binding_sha256: string
};
async function trackingCut(client:PoolClient, options:TrackingPause) {
    const c=options._connection, ns=(n:string)=>pgNamespace(c._schema,n);
    const state=assertPostgreSQLPause(options._pause,options._owner,c);
    if(c._expected_schema_version!==5) throw pgError("CONFIG");
    const row=(await client.query(`SELECT s.*,m.description,m.checksum FROM ${ns("ep_store")} s,
        ${ns("ep_migrations")} m WHERE s.singleton AND m.version=5`)).rows[0];
    const {instance,origin}=await recoveryState(client,c._schema,c._expected_store_id);
    await checkTrackingLayout(client,c._schema,state.runtimeRole(),!!state.frame._read_only);
    if (!row || row.store_id!==c._expected_store_id || row.inventory_sha256!==c._expected_inventory_sha256 ||
        row.schema_version!==5 || row.checksum!==MIGRATION_CHECKSUMS[5] || !["active","admitted",...(state.frame._read_only?["quarantined"]:[])].includes(instance.lifecycle) ||
        instance.incarnation!==state.frame._incarnation ||
        row.description!==await trackingDescription(client,c._schema,options._tracking)) throw pgError("SCHEMA_MISMATCH");
    if(!/^[a-f0-9]{64}$/.test(options._binding_sha256))throw pgError("CONFIG");
    const expected={_format:"tracked-v1",_incarnation:instance.incarnation,_mapping_sha256:digest(row.description),
        _policy_sha256:digest(canonicalJSON([options._tracking._policy_sha256,options._binding_sha256]))};
    const generation=row.coverage?._generation;
    if (row.coverage!==null && (typeof generation!=="string" || !/^[a-f0-9-]{36}$/.test(generation) ||
        canonicalJSON(row.coverage)!==canonicalJSON({...expected,_generation:generation}))) throw pgError("SCHEMA_MISMATCH");
    return {expected,generation:generation??null,origin:origin as PostgreSQLRestoreOrigin|null};
}

/** Only available during an authentic drained owner pause. No business scan. */
export async function inspectTrackedStore(options:TrackingPause) {
    const c=options._connection;
    assertPostgreSQLPause(options._pause,options._owner,c);
    const pool=new Pool({...poolConfiguration(c),max:1});
    pool.on("error",()=>{});
    let client:PoolClient|undefined;
    try {
        client=await pool.connect();
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await client.query("SET LOCAL search_path=pg_catalog");
        const {generation,expected,origin}=await trackingCut(client,options);
        const marks=[];
        if(options._tracking._integrity) {
            if(!options._entities) throw pgError("PLACEMENT");
            const inventory=postgresqlInventory(options._entities);
            if(inventory._sha256!==c._expected_inventory_sha256) throw pgError("SCHEMA_MISMATCH");
            const {pending}=integrityPlan(c._schema,inventory._layouts,options._tracking._integrity);
            if(pending.length) marks.push(...(await client.query(pending.join(" UNION ALL "))).rows);
        } else for(const lane of [1,2]) {
            const rows=(await client.query(`SELECT lane,space,key,stamp FROM ${pgNamespace(c._schema,"ep_change")}
                WHERE lane=$1 ORDER BY space,key`,[lane])).rows;
            marks.push(...rows);
        }
        await client.query("COMMIT");
        await options._owner.probe();
        assertPostgreSQLPause(options._pause,options._owner,c);
        return {_origin:origin,_generation:generation as string|null,_incarnation:expected._incarnation as string,
            _marks:marks as {lane:number;space:string;key:string;stamp?:string}[]};
    } catch(error) { throw sanitizedPGError(error); }
    finally { client?.release(true); await pool.end(); }
}

/** Trusted full verifier only. The same pause must span both snapshots and publication. */
export async function certifyTrackedStore(options:TrackingPause & PostgreSQLMaintenanceOptions & {
    _verified_quiet:true; _domains:{space:string;key:string}[]
}) {
    const c=options._connection;
    const state=assertPostgreSQLPause(options._pause,options._owner,c);
    if (state.frame._read_only || options._verified_quiet!==true || state.runtimeRole()!==options._runtime_role) throw pgError("INITIALIZATION_AUTHORITY");
    await maintenance(options,async client=>{
        const ns=(n:string)=>pgNamespace(c._schema,n);
        const {expected}=await trackingCut(client,options);
        // This maintenance role owns the tables. The ordinary runtime ACL test
        // intentionally rejects it. Match the migration and actual live fence instead.
        const ddl=(await client.query(`SELECT description FROM ${ns("ep_migrations")} WHERE version=3`)).rows[0];
        const fence=(await client.query(`SELECT store_id,required,owner_id,epoch::text AS epoch
            FROM ${ns("ep_fence")} WHERE singleton FOR SHARE`)).rows;
        if (ddl?.description!=="fence-v1:"+await fingerprint(client,c._schema,"ep_fence") ||
            fence.length!==1 || !fence[0].required || fence[0].store_id!==c._expected_store_id ||
            fence[0].owner_id!==state.frame._owner_id || fence[0].epoch!==state.frame._epoch) throw pgError("STORE_IDENTITY");
        if(!options._tracking._integrity) await client.query(`INSERT INTO ${ns("ep_change")} SELECT 0,space,key,gen_random_uuid()
            FROM jsonb_to_recordset($1::jsonb) AS d(space text,key text) ON CONFLICT DO NOTHING`,[JSON.stringify(options._domains)]);
        await client.query(`DELETE FROM ${ns("ep_change")} WHERE lane IN (1,2)`);
        await client.query(`UPDATE ${ns("ep_store")} SET coverage=$1 WHERE singleton`,[{...expected,_generation:randomUUID()}]);
        await options._owner.probe();
        assertPostgreSQLPause(options._pause,options._owner,c);
    });
}
