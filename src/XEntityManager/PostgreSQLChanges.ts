import type { PoolClient, Client } from "pg";
import { canonicalJSON, digest, pgError } from "./PostgreSQLValues.js";
import { pgNamespace } from "./PostgreSQLRuntime.js";
import { recoveryDescription } from "./PostgreSQLRecovery.js";
import { catalogFingerprints } from "./PostgreSQLCatalog.js";

type Namespace = (name: string) => string;
export type PostgreSQLChangeRoute = {
    _entity: string;
    _domains: { _space: string; _field?: string }[];
    _watch: boolean;
};
type Effect = { _entity: string; _before?: Record<string, any>; _after?: Record<string, any> };
export type PostgreSQLTracking = { _integrity?:import("./PostgreSQLIntegrity.js").PostgreSQLIntegrity; _routes: PostgreSQLChangeRoute[]; _policy_sha256: string };
type Queryable = Pick<Client, "query">;

export function trackingDDL(ns: Namespace) {
    return [
        `ALTER TABLE ${ns("ep_store")} ADD COLUMN coverage jsonb CHECK (jsonb_typeof(coverage)='object')`,
        `CREATE TABLE ${ns("ep_change")} (lane smallint NOT NULL CHECK(lane IN(0,1,2)),space text COLLATE "C" NOT NULL CHECK(space<>''),key text COLLATE "C" NOT NULL CHECK(key<>''),stamp uuid NOT NULL,PRIMARY KEY(lane,space,key))`
    ];
}

export function checkTracking(plan: PostgreSQLTracking, names: string[]) {
    if (!/^[a-f0-9]{64}$/.test(plan._policy_sha256) || !names.length ||
        new Set(names).size !== names.length ||
        canonicalJSON(plan._routes.map(r=>r._entity).sort()) !== canonicalJSON([...names].sort())) throw pgError("PLACEMENT");
    for (const route of plan._routes) {
        if (!route._domains.length || typeof route._watch !== "boolean" ||
            route._domains.some(d=>!/^\w+$/.test(d._space) || d._field !== undefined && !/^_\w+$/.test(d._field)))
            throw pgError("PLACEMENT");
    }
    return digest(canonicalJSON(plan));
}

export async function trackingDescription(client: Queryable, schema: string, plan: PostgreSQLTracking) {
    const tables = await catalogFingerprints(client, schema, ["ep_store","ep_change"]);
    return canonicalJSON({ plan, tables, recovery:await recoveryDescription(client,schema) });
}

export async function checkTrackingLayout(client: Queryable, schema: string, runtime: string, readOnly=false) {
    const ns=(n:string)=>pgNamespace(schema,n);
    const row=(await client.query(`SELECT description,
        has_table_privilege($1, $2, 'SELECT') AND CASE WHEN $4 THEN
            NOT has_any_column_privilege($1,$2,'INSERT,UPDATE') AND NOT has_table_privilege($1,$2,'DELETE')
        ELSE has_table_privilege($1,$2,'INSERT') AND has_column_privilege($1,$2,'stamp','UPDATE')
            AND NOT has_column_privilege($1,$2,'lane','UPDATE')
            AND NOT has_column_privilege($1,$2,'space','UPDATE')
            AND NOT has_column_privilege($1,$2,'key','UPDATE') END
        AND NOT has_table_privilege($1,$2,'DELETE')
        AND NOT EXISTS (
            SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
            WHERE c.oid IN (to_regclass($2),to_regclass($3)) AND g.grantee<>c.relowner
            AND g.privilege_type<>'SELECT' AND NOT (c.oid=to_regclass($2) AND g.grantee=to_regrole($1)
                AND NOT $4 AND g.privilege_type='INSERT' AND NOT g.is_grantable))
        AND NOT EXISTS (
            SELECT FROM pg_class c JOIN pg_attribute a ON a.attrelid=c.oid
            CROSS JOIN LATERAL aclexplode(a.attacl) g
            WHERE c.oid IN (to_regclass($2),to_regclass($3)) AND g.grantee<>c.relowner
            AND g.privilege_type<>'SELECT' AND NOT (c.oid=to_regclass($2) AND g.grantee=to_regrole($1)
                AND NOT $4 AND g.privilege_type='UPDATE' AND a.attname='stamp' AND NOT g.is_grantable))
        AND NOT has_table_privilege($1,$2,'TRUNCATE,TRIGGER,MAINTAIN,DELETE WITH GRANT OPTION')
        AND NOT has_any_column_privilege($1,$2,'UPDATE WITH GRANT OPTION,INSERT WITH GRANT OPTION,REFERENCES')
        AND NOT has_any_column_privilege($1,$3,'INSERT,UPDATE')
        AND NOT has_table_privilege($1,$3,'DELETE,TRUNCATE,TRIGGER,MAINTAIN') AS ok
        FROM ${ns("ep_migrations")} WHERE version=5`,[runtime,ns("ep_change"),ns("ep_store"),readOnly])).rows[0];
    if (!row?.ok || row.description !== await trackingDescription(client,schema,JSON.parse(row.description).plan))
        throw pgError("SCHEMA_MISMATCH");
}

/** Inside the same transaction as the affected records. No omission or implicit certification. */
export async function captureChanges(client: PoolClient, ns: Namespace, effects: Effect[]) {
    if (!effects.length) return;
    const {description}=(await client.query(`SELECT description FROM ${ns("ep_migrations")} WHERE version=5`)).rows[0];
    const plan: PostgreSQLTracking=JSON.parse(description).plan;
    const marks=new Map<string, {lane:number;space:string;key:string}>();
    function add(lane:number, space:string, key:string) {
        if (typeof key!=="string" || !key) throw pgError("PLACEMENT");
        marks.set(canonicalJSON([lane,space,key]),{lane,space,key});
    }
    for (const effect of effects) {
        const route=plan._routes.find(r=>r._entity===effect._entity);
        if (!route) throw pgError("PLACEMENT");
        for (const image of [effect._before,effect._after]) if (image) {
            for (const d of route._domains) add(0,d._space,d._field===undefined?"*":image[d._field]);
            // A changed source stays suspect through delete/recreate until independently checked.
            if (!plan._integrity && route._watch) add(2,route._entity,image._id);
        }
    }
    const result=await client.query(`WITH changes AS MATERIALIZED (
        SELECT lane,space,key,gen_random_uuid() stamp FROM jsonb_to_recordset($1::jsonb) AS i(lane smallint,space text,key text)
    ) INSERT INTO ${ns("ep_change")}(lane,space,key,stamp)
        SELECT * FROM (SELECT * FROM changes UNION ALL SELECT 1,space,key,stamp FROM changes WHERE lane=0 AND $2) x
        ORDER BY lane,space COLLATE "C",key COLLATE "C"
        ON CONFLICT (lane,space,key) DO UPDATE SET stamp=EXCLUDED.stamp`,[JSON.stringify([...marks.values()]),!plan._integrity]);
    if (result.rowCount!==marks.size+(plan._integrity?0:[...marks.values()].filter(m=>m.lane===0).length)) throw pgError("SCHEMA_MISMATCH");
}
