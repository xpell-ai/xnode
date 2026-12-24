import type { Client } from "pg";
import { canonicalJSON, digest, pgError } from "./PostgreSQLValues.js";
import { pgNamespace } from "./PostgreSQLRuntime.js";

// One table or the ordered recovery pair. Only the SQL plan can be reused.
// Every execution resolves the names and reads activation and DDL again.
export async function catalogFingerprints(client: Pick<Client, "query">, schema: string,
    tables: readonly [string] | readonly [string, string]) {
    const names = [...tables, "ep_store", "ep_migrations", "ep_entities"].map(name => pgNamespace(schema, name));
    // Fixed cardinality lets the planner cost both shapes without inspecting
    // the supplied names. Never interpolate a relation into the prepared text.
    const inputs = names.map((_, i) => `($${i + 1}::text,${i + 1})`).join(",");
    const { rows } = await client.query({
        name: "xpell_catalog_fingerprints_v1_" + tables.length,
        values: names,
        text: `WITH required AS MATERIALIZED (
          SELECT c.oid, t.pos, c.relkind, c.relpersistence,
            NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid WHERE i.indrelid=c.oid
              AND (NOT i.indisvalid OR NOT i.indisready OR NOT i.indislive OR ic.relkind<>'i' OR ic.relpersistence<>'p')) AS indexes_ready,
            NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgrelid=c.oid AND NOT g.tgisinternal AND g.tgenabled<>'O') AS triggers_enabled
          FROM (VALUES ${inputs}) t(name,pos) LEFT JOIN pg_class c ON c.oid=to_regclass(t.name)
        )
        SELECT r.pos, CASE WHEN NOT EXISTS (
          SELECT FROM required WHERE relkind IS DISTINCT FROM 'r' OR relpersistence IS DISTINCT FROM 'p'
            OR NOT indexes_ready OR NOT triggers_enabled
        ) THEN (SELECT row_to_json(ddl) FROM (SELECT
            (SELECT json_agg(row_to_json(c) ORDER BY c.attnum) FROM (SELECT a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull,a.attcollation::regcollation::text AS collation,pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum WHERE a.attrelid=r.oid AND a.attnum>0 AND NOT a.attisdropped) c) AS columns,
            (SELECT json_agg(pg_get_indexdef(i.indexrelid) ORDER BY pg_get_indexdef(i.indexrelid)) FROM pg_index i WHERE i.indrelid=r.oid) AS indexes,
            (SELECT json_agg(pg_get_constraintdef(c.oid) ORDER BY pg_get_constraintdef(c.oid)) FROM pg_constraint c WHERE c.conrelid=r.oid) AS constraints,
            (SELECT json_agg(json_build_array(pg_get_triggerdef(t.oid),pg_get_functiondef(t.tgfoid)) ORDER BY t.tgname) FROM pg_trigger t WHERE t.tgrelid=r.oid AND NOT t.tgisinternal) AS triggers
        ) ddl) END AS evidence
        FROM required r WHERE r.pos <= ${tables.length} ORDER BY r.pos`
    });
    if (rows.length !== tables.length || rows.some((row, i) => row.pos !== i + 1 || !row.evidence?.columns))
        throw pgError("SCHEMA_MISMATCH");
    return rows.map(row => digest(canonicalJSON(row.evidence)));
}
