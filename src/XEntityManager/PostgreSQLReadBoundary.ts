/**
 * One admission witness, compared inside every statement snapshot.
 * Keep data/statistics out of the schema witness. Relational ACLs, role
 * membership and the executable definitions are part of the boundary.
 * Native schema verification still runs between both admission samples.
 */
export function readBoundary(schema: string, ns:(table:string)=>string) {
    // The connection parser has already validated the schema identifier.
    const name = "'" + schema.replaceAll("'", "''") + "'";
    return `(WITH n AS MATERIALIZED (SELECT oid,nspowner,nspacl FROM pg_namespace WHERE nspname=${name}),
      objects AS MATERIALIZED (SELECT oid,relname,relowner,relkind,relpersistence,relacl,
        relrowsecurity,relforcerowsecurity,reloptions,relreplident,relispartition,relam
        FROM pg_class WHERE relnamespace=(SELECT oid FROM n))
      SELECT encode(sha256(convert_to(json_build_array(
        (SELECT row_to_json(n) FROM n),
        (SELECT json_agg(a ORDER BY singleton) FROM ${ns("ep_store")} a),
        (SELECT json_agg(a ORDER BY identity_hash) FROM ${ns("ep_entities")} a),
        (SELECT json_agg(a ORDER BY version) FROM ${ns("ep_migrations")} a),
        (SELECT json_agg(a ORDER BY singleton) FROM ${ns("ep_restore_admission")} a),
        (SELECT json_agg(a ORDER BY singleton) FROM ${ns("ep_store_instance")} a),
        (SELECT json_agg(o ORDER BY oid) FROM objects o),
        (SELECT json_agg(ROW(a.attrelid,a.attnum,a.attname,a.atttypid,a.atttypmod,a.attcollation,a.attnotnull,
          a.attidentity,a.attgenerated,a.attisdropped,a.attacl,a.atthasdef) ORDER BY a.attrelid,a.attnum)
          FROM pg_attribute a JOIN objects o ON o.oid=a.attrelid WHERE a.attnum>0),
        (SELECT json_agg(d ORDER BY d.oid) FROM pg_attrdef d JOIN objects o ON o.oid=d.adrelid),
        (SELECT json_agg(i ORDER BY i.indexrelid) FROM pg_index i JOIN objects o ON i.indrelid=o.oid),
        (SELECT json_agg(c ORDER BY c.oid) FROM pg_constraint c WHERE connamespace=(SELECT oid FROM n)),
        (SELECT json_agg(t ORDER BY t.oid) FROM pg_trigger t JOIN objects o ON o.oid=t.tgrelid),
        (SELECT json_agg(p ORDER BY p.oid) FROM pg_proc p WHERE pronamespace=(SELECT oid FROM n)),
        (SELECT json_agg(p ORDER BY p.oid) FROM pg_policy p JOIN objects o ON o.oid=p.polrelid),
        (SELECT json_agg(w ORDER BY w.oid) FROM pg_rewrite w JOIN objects o ON o.oid=w.ev_class),
        (SELECT json_agg(ROW(oid,rolname,rolsuper,rolinherit,rolcreaterole,rolcreatedb,rolcanlogin,
          rolreplication,rolbypassrls,rolconnlimit,rolvaliduntil,rolconfig) ORDER BY oid) FROM pg_roles),
        (SELECT json_agg(m ORDER BY oid) FROM pg_auth_members m),
        (SELECT json_build_array(oid,datdba,datacl,datallowconn,datconnlimit) FROM pg_database WHERE datname=current_database())
      )::text,'UTF8')),'hex'))`;
}
