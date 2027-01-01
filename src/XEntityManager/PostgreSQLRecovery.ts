import { catalogFingerprints } from "./PostgreSQLCatalog.js";
import type { Client } from "pg";
import { canonicalJSON, digest, pgError } from "./PostgreSQLValues.js";
import { pgNamespace, poolConfiguration, type PostgreSQLConnectionOptions } from "./PostgreSQLRuntime.js";

type SQL = Pick<Client, "query">;
export const RECOVERY_TABLES = ["ep_store_instance", "ep_restore_admission"] as const;
export const RECOVERY_FUNCTIONS = ["ep_instance_guard", "ep_admission_guard"] as const;
export const uuid = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s);
export function recoveryDDL(schema: string, successor=false): string[] {
    const ns = (n: string) => pgNamespace(schema, n);
    return [
        `CREATE TABLE ${ns("ep_store_instance")} (singleton boolean PRIMARY KEY CHECK(singleton),store_id text NOT NULL,incarnation uuid NOT NULL,lifecycle text NOT NULL CHECK(lifecycle IN ('active','quarantined','admitted','retired')),origin text CHECK(origin IS NULL OR json_typeof(origin::json)='object'),CHECK((lifecycle='active' AND origin IS NULL) OR (lifecycle IN ('quarantined','admitted') AND origin IS NOT NULL) OR lifecycle='retired'))`,
        `CREATE TABLE ${ns("ep_restore_admission")} (singleton boolean PRIMARY KEY CHECK(singleton),store_id text NOT NULL,source_incarnation uuid NOT NULL,source_anchor text CHECK(source_anchor IS NULL OR json_typeof(source_anchor::json)='object'),retirement_epoch bigint CHECK(retirement_epoch>0),selected_target text CHECK(selected_target IS NULL OR json_typeof(selected_target::json)='object'),selection_provenance text CHECK(selection_provenance IS NULL OR json_typeof(selection_provenance::json)='object'),CHECK((source_anchor IS NULL)=(retirement_epoch IS NULL)),CHECK((selected_target IS NULL)=(selection_provenance IS NULL)),CHECK(selected_target IS NULL OR source_anchor IS NOT NULL))`,
        `CREATE ${successor?"OR REPLACE ":""}FUNCTION ${ns("ep_instance_guard")}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
BEGIN
 IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='E_ENTITY_POSTGRESQL_RECOVERY_IMMUTABLE'; END IF;
 IF TG_OP='UPDATE' THEN
  IF current_setting('xpell.empty_restore',true)='v4' AND NEW.lifecycle='quarantined' AND ${successor?"OLD.lifecycle IN ('active','admitted')":"OLD.lifecycle='active' AND OLD.origin IS NULL"}
   AND NEW.origin IS NOT NULL AND NEW.store_id=OLD.store_id AND NEW.singleton=OLD.singleton AND NEW.incarnation<>OLD.incarnation THEN RETURN NEW; END IF;
  IF NEW.singleton IS DISTINCT FROM OLD.singleton OR NEW.store_id IS DISTINCT FROM OLD.store_id OR NEW.incarnation IS DISTINCT FROM OLD.incarnation OR NEW.origin IS DISTINCT FROM OLD.origin
   OR NOT ((${successor?"OLD.lifecycle IN ('active','admitted')":"OLD.lifecycle='active'"} AND NEW.lifecycle='retired') OR (OLD.lifecycle='quarantined' AND NEW.lifecycle='admitted') OR NEW.lifecycle=OLD.lifecycle) THEN
   RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='E_ENTITY_POSTGRESQL_RECOVERY_IMMUTABLE'; END IF;
 END IF; RETURN NEW;
END $guard$`,
        `CREATE FUNCTION ${ns("ep_admission_guard")}() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $guard$
BEGIN
 IF TG_OP IN ('DELETE','TRUNCATE') THEN RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='E_ENTITY_POSTGRESQL_RECOVERY_IMMUTABLE'; END IF;
 IF TG_OP='UPDATE' THEN
  IF current_setting('xpell.empty_restore',true)='v4' AND NEW.store_id=OLD.store_id AND NEW.singleton=OLD.singleton AND NEW.source_incarnation<>OLD.source_incarnation
   AND NEW.source_anchor IS NULL AND NEW.retirement_epoch IS NULL AND NEW.selected_target IS NULL AND NEW.selection_provenance IS NULL THEN RETURN NEW; END IF;
  IF NEW.singleton IS DISTINCT FROM OLD.singleton OR NEW.store_id IS DISTINCT FROM OLD.store_id OR NEW.source_incarnation IS DISTINCT FROM OLD.source_incarnation
   OR OLD.source_anchor IS NOT NULL AND (NEW.source_anchor IS DISTINCT FROM OLD.source_anchor OR NEW.retirement_epoch IS DISTINCT FROM OLD.retirement_epoch)
   OR OLD.selected_target IS NOT NULL AND (NEW.selected_target IS DISTINCT FROM OLD.selected_target OR NEW.selection_provenance IS DISTINCT FROM OLD.selection_provenance) THEN
   RAISE EXCEPTION USING ERRCODE='P0001',MESSAGE='E_ENTITY_POSTGRESQL_RECOVERY_IMMUTABLE'; END IF;
 END IF; RETURN NEW;
END $guard$`,
        ...RECOVERY_TABLES.flatMap((table, i) => [
            `CREATE TRIGGER ep_recovery_guard BEFORE INSERT OR UPDATE OR DELETE ON ${ns(table)} FOR EACH ROW EXECUTE FUNCTION ${ns(RECOVERY_FUNCTIONS[i])}()`,
            `CREATE TRIGGER ep_recovery_truncate BEFORE TRUNCATE ON ${ns(table)} FOR EACH STATEMENT EXECUTE FUNCTION ${ns(RECOVERY_FUNCTIONS[i])}()`])
    ];
}
export const recoveryChecksum = digest(canonicalJSON(recoveryDDL("_xpell_schema")));
export async function recoveryDescription(client: SQL, schema: string) {
    return "recovery-v1:" + digest(canonicalJSON(await catalogFingerprints(client, schema, RECOVERY_TABLES)));
}
export async function verifyRecoveryStructure(client: SQL, schema: string) {
    const rows = (await client.query(`SELECT version,checksum,description FROM ${pgNamespace(schema,"ep_migrations")} WHERE version IN (4,5) ORDER BY version`)).rows;
    const expected=rows[1] ? JSON.parse(rows[1].description).recovery : rows[0]?.description;
    if (rows[0]?.version!==4 || rows[0].checksum !== recoveryChecksum || expected !== await recoveryDescription(client, schema)) throw pgError("SCHEMA_MISMATCH");
    const acl=(await client.query(`SELECT pg_has_role(current_user,c.relowner,'MEMBER') AS owner,
        has_table_privilege(current_user,c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES') OR
        has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE,REFERENCES') AS writable
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($2::text[])`,[schema,[...RECOVERY_TABLES]])).rows;
    if(acl.length!==2||acl.some(a=>!a.owner&&a.writable))throw pgError("ROLE");
}
export async function recoveryState(client: SQL, schema: string, storeId: string) {
    await verifyRecoveryStructure(client, schema);
    const ns = (n: string) => pgNamespace(schema,n);
    const instances = (await client.query(`SELECT * FROM ${ns("ep_store_instance")} WHERE singleton`)).rows;
    const slots = (await client.query(`SELECT *,retirement_epoch::text AS retirement_epoch FROM ${ns("ep_restore_admission")} WHERE singleton`)).rows;
    const i = instances[0], a = slots[0];
    if (instances.length !== 1 || slots.length !== 1 || i.store_id !== storeId || a.store_id !== storeId || !uuid(i.incarnation) || a.source_incarnation !== i.incarnation ||
        !["active","quarantined","admitted","retired"].includes(i.lifecycle)) throw pgError("RESTORE_ADMISSION");
    let origin: any = null;
    try { if (i.origin !== null) { origin=JSON.parse(i.origin); if(canonicalJSON(origin)!==i.origin) throw Error(); } } catch { throw pgError("RESTORE_ADMISSION"); }
    if (i.lifecycle === "active" && origin !== null || ["quarantined","admitted"].includes(i.lifecycle) && !origin ||
        i.lifecycle !== "retired" && [a.source_anchor,a.retirement_epoch,a.selected_target,a.selection_provenance].some(v=>v!==null) ||
        i.lifecycle === "retired" && (!a.source_anchor || !/^[1-9]\d*$/.test(a.retirement_epoch))) throw pgError("RESTORE_ADMISSION");
    return { instance:i as {store_id:string;incarnation:string;lifecycle:string;origin:string|null}, admission:a, origin };
}
export function physicalEndpoint(c: PostgreSQLConnectionOptions, config = poolConfiguration(c)) {
    const u=new URL(config.connectionString!);
    return canonicalJSON([u.hostname,u.port||"5432",c._database,c._schema,c._tls._mode,digest(canonicalJSON(config.ssl))]);
}
export async function physicalTarget(client: SQL, c: PostgreSQLConnectionOptions, endpoint: string) {
    const state=await recoveryState(client,c._schema,c._expected_store_id);
    const rows=(await client.query(`SELECT d.oid::text AS db,n.oid::text AS schema FROM pg_database d JOIN pg_namespace n ON n.nspname=$1 WHERE d.datname=current_database()`,[c._schema])).rows;
    if(rows.length!==1)throw pgError("RESTORE_ADMISSION");
    return {_endpoint:endpoint,_database_oid:rows[0].db as string,_schema_oid:rows[0].schema as string,
        _store_id:c._expected_store_id,_inventory_sha256:c._expected_inventory_sha256,_incarnation:state.instance.incarnation};
}

/** Fixed qualified-role envelope while no business writer may exist. */
export async function verifyQuarantineRoles(client:SQL,c:PostgreSQLConnectionOptions,runtimeRole:string,ownerRole:string) {
    const roles=(await client.query(`SELECT r.oid,r.rolname,r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,
        EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid) AS member,
        has_database_privilege(r.oid,current_database(),'CREATE,TEMP') AS dbcreate,has_schema_privilege(r.oid,$3,'CREATE') AS ddl
        FROM pg_roles r WHERE rolname IN ($1,$2)`,[runtimeRole,ownerRole,c._schema])).rows;
    if(runtimeRole===ownerRole||roles.length!==2||roles.some(r=>[r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolreplication,r.rolbypassrls,r.member,r.dbcreate,r.ddl].some(Boolean)))throw pgError("ROLE");
    const names=new Map(roles.map(r=>[r.oid,r.rolname]));
    const grants=(await client.query(`SELECT c.relname,c.relowner,g.grantee,g.privilege_type,NULL::text AS column_name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) g WHERE n.nspname=$1 AND c.relkind='r'
        UNION ALL SELECT c.relname,c.relowner,g.grantee,g.privilege_type,a.attname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
        CROSS JOIN LATERAL aclexplode(a.attacl) g WHERE n.nspname=$1`,[c._schema])).rows;
    for(const g of grants)if(g.grantee!==g.relowner&&["INSERT","UPDATE","DELETE","TRUNCATE","TRIGGER","REFERENCES"].includes(g.privilege_type)) {
        const name=names.get(g.grantee),allowed=name===runtimeRole?["lock_anchor"]:name===ownerRole?["owner_id","epoch","lock_anchor"]:[];
        if(g.relname!=="ep_fence"||g.privilege_type!=="UPDATE"||!allowed.includes(g.column_name))throw pgError("ROLE");
    }
}
