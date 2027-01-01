import {canonicalJSON, digest, literal, pgError, quote, type PGLayout} from "./PostgreSQLValues.js";
import {pgNamespace} from "./PostgreSQLRuntime.js";

// Declarative application policy. No caller-supplied SQL, physical names or operators.
type Match = { _path:string[]; _in:string[] };
export type PostgreSQLIntegrity = {
    _references:{_entity:string; _fields:string[]; _target:string; _keys:string[]}[];
    _unique:{_entity:string; _fields:string[]}[];
    _bounds:{_entity:string; _field:string; _available:string; _reserved:string; _counts:string[]}[];
    // Disjunction of complete terminal cases. A missing or unknown value stays open.
    _pending:{_entity:string; _terminal:Match[][]}[];
};

export function integrityPlan(schema:string, layouts:PGLayout[], policy:PostgreSQLIntegrity) {
    const table=(name:string)=>{
        const matches=layouts.filter(l=>l._definition._id===name);
        if(matches.length!==1) throw pgError("PLACEMENT");
        return pgNamespace(schema,matches[0]._table);
    };
    const field=(entity:string,key:string)=>{
        const f=layouts.find(l=>l._definition._id===entity)?._fields.find(f=>f._name===key);
        if(!f) throw pgError("PLACEMENT");
        return quote(f._column);
    };
    const key=(name:string)=>{
        if(!/^_[a-z0-9_]+$/.test(name)) throw pgError("PLACEMENT");
        return literal(name);
    };
    const columns=(entity:string, names:string[])=>{
        if(!names.length || new Set(names).size!==names.length) throw pgError("PLACEMENT");
        return names.map(n=>field(entity,n)).join(",");
    };
    const ddl:string[]=[], pending:string[]=[], indexes=new Set<string>();
    for(const {_entity,_fields} of [...policy._unique,...policy._references.map(r=>({_entity:r._target,_fields:r._keys}))]) {
        const spec=table(_entity)+" ("+columns(_entity,_fields)+")";
        if(!indexes.has(spec)) ddl.push(`CREATE UNIQUE INDEX ${quote("uq_"+digest(spec).slice(0,48))} ON ${spec}`);
        indexes.add(spec);
    }
    for(const {_entity,_fields,_target,_keys} of policy._references) {
        if(_fields.length!==_keys.length) throw pgError("PLACEMENT");
        ddl.push(`ALTER TABLE ${table(_entity)} ADD FOREIGN KEY (${columns(_entity,_fields)}) REFERENCES ${table(_target)} (${columns(_target,_keys)}) DEFERRABLE INITIALLY DEFERRED`);
    }
    for(const {_entity,_field,_available,_reserved,_counts} of policy._bounds) {
        const doc=field(_entity,_field);
        const number=(k:string)=>`((${doc}->>${key(k)})::numeric)`;
        const checks=[_available,_reserved,..._counts].map(k=>
            `jsonb_typeof(${doc}->${key(k)})='number' AND ${number(k)} BETWEEN 0 AND 9007199254740991 AND trunc(${number(k)})=${number(k)}`);
        checks.push(`${number(_reserved)}<=${number(_available)}`);
        ddl.push(`ALTER TABLE ${table(_entity)} ADD CHECK ((${checks.join(" AND ")}) IS TRUE)`);
    }
    for(const {_entity,_terminal} of policy._pending) {
        if(!_terminal.length || _terminal.some(group=>!group.length)) throw pgError("PLACEMENT");
        const closed=_terminal.map(group=>"("+group.map(({_path,_in})=>{
            if(!_in.length || _in.some(v=>!/^[a-z0-9_]+$/.test(v))) throw pgError("PLACEMENT");
            const [column,...path]=_path;
            let value=field(_entity,column);
            if(path.length) value=`(${value} #>> ARRAY[${path.map(key).join(",")}])`;
            return `${value} IN (${_in.map(literal).join(",")})`;
        }).join(" AND ")+")").join(" OR ");
        const id=field(_entity,"_id"), where=`(${closed}) IS NOT TRUE`;
        const name="op_"+digest(canonicalJSON([table(_entity),where])).slice(0,48);
        ddl.push(`CREATE INDEX ${quote(name)} ON ${table(_entity)} (${id}) WHERE ${where}`);
        pending.push(`SELECT 2 AS lane,${literal(_entity)} AS space,${id} AS key FROM ${table(_entity)} WHERE ${where}`);
    }
    return {ddl,pending};
}
