import { createHash, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { EntityPhysicalIdentity } from "./EntityProvider.js";
import { XError } from "@xpell/core";

export const pgError = (reason: string, meta: Record<string, unknown> = {}) =>
    new XError(`E_ENTITY_POSTGRESQL_${reason}`, "PostgreSQL entity operation rejected", { _meta: { _reason: reason, ...meta } });

export function canonicalJSON(value: any): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJSON).join(",")}]`;
    if (value && typeof value === "object") return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJSON(value[k])}`).join(",")}}`;
    const encoded = JSON.stringify(value);
    if (encoded === undefined || typeof value === "number" && !Number.isFinite(value)) throw pgError("VALUE");
    return encoded;
}
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const definitionDigest = (definition: any) => digest(canonicalJSON(definition));
export const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
export const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Fixed WTF-8 codec. SQLite Node22 parity is qualified; Node24 lone-surrogate parity is explicitly deferred. */
export function sqliteStringKey(value: string): Buffer {
    const bytes: number[] = [];
    for (let i = 0; i < value.length; i++) {
        let cp = value.charCodeAt(i);
        const next = value.charCodeAt(i + 1);
        if (cp >= 0xd800 && cp <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
            cp = 0x10000 + ((cp - 0xd800) << 10) + next - 0xdc00; i++;
        }
        if (cp < 0x80) bytes.push(cp);
        else if (cp < 0x800) bytes.push(0xc0 | cp >> 6, 0x80 | cp & 63);
        else if (cp < 0x10000) bytes.push(0xe0 | cp >> 12, 0x80 | cp >> 6 & 63, 0x80 | cp & 63);
        else bytes.push(0xf0 | cp >> 18, 0x80 | cp >> 12 & 63, 0x80 | cp >> 6 & 63, 0x80 | cp & 63);
    }
    return Buffer.from(bytes);
}

/** New-store physical layout; metadata migrations v1-v4 are unchanged. */
export const RELATIONAL_CODEC = "postgresql-relational-v1";
const reservedTables = ["ep_store", "ep_migrations", "ep_entities", "ep_fence", "ep_store_instance", "ep_restore_admission"];
export function nativeString(value: string): string {
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        if (!c || c >= 0xdc00 && c <= 0xdfff) throw pgError("VALUE_ENCODING");
        if (c >= 0xd800 && c <= 0xdbff) {
            const next = value.charCodeAt(++i);
            if (!(next >= 0xdc00 && next <= 0xdfff)) throw pgError("VALUE_ENCODING");
        }
    }
    return value;
}
function identifier(value: string, used: Set<string>): string {
    let valid = false;
    try { nativeString(value); valid = value.length > 0 && Buffer.byteLength(value) <= 63; } catch {}
    if (valid && !used.has(value)) { used.add(value); return value; }
    const prefix = value.replace(/[^a-zA-Z0-9_\-]/g, "_").slice(0, 44) || "field";
    for (let i = 0; ; i++) {
        const name = prefix + "__" + digest(canonicalJSON([value, i])).slice(0, 16);
        if (!used.has(name)) { used.add(name); return name; }
    }
}
export function physicalTableNames(identities: readonly EntityPhysicalIdentity[]): Map<string, string> {
    const counts = new Map<string, number>();
    for (const id of identities) counts.set(id._logical_entity_id, (counts.get(id._logical_entity_id) ?? 0) + 1);
    const used = new Set(reservedTables), names = new Map<string, string>();
    const ordered = [...identities].sort((a, b) => a._physical_identity < b._physical_identity ? -1 : 1);
    for (const id of ordered) {
        const name = id._logical_entity_id;
        let valid = false; try { nativeString(name); valid = !!name && Buffer.byteLength(name) <= 63; } catch {}
        if (valid && counts.get(name) === 1 && !used.has(name)) { used.add(name); names.set(id._physical_identity, name); }
    }
    for (const id of ordered) if (!names.has(id._physical_identity)) {
        const parts = id._physical_identity.split("::");
        const prefix = id._storage_scope === "app"
            ? [Buffer.from(parts[2], "base64url").toString("utf8"), Buffer.from(parts[1], "base64url").toString("utf8"), id._logical_entity_id].join("__")
            : id._storage_scope + "__" + id._logical_entity_id;
        names.set(id._physical_identity, identifier(prefix, used));
    }
    return names;
}
export type PGField = { _name: string; _column: string; _type: string; _sql: string; _indexed: boolean; _unique: boolean; _required: boolean; _immutable: boolean; _digest?: string; _bounded_bytes?: number };
export type PGLayout = { _definition: any; _schema: Record<string, any>; _fields: PGField[]; _table: string; _identity: string; _definition_hash: string; _layout_hash: string; _append_only: boolean; _row_key: string; _absent: string };

export function layoutFor(definition: any, identity: string, table?: string): PGLayout {
    definitionDigest(definition);
    const copy = JSON.parse(JSON.stringify(definition));
    if (copy._storage?._append_only !== undefined && typeof copy._storage._append_only !== "boolean") throw pgError("SCHEMA_UNSUPPORTED");
    if (!copy._schema || typeof copy._schema !== "object" || Array.isArray(copy._schema)) throw pgError("SCHEMA");
    const schema = copy._schema;
    schema._id ??= { _type: "ObjectId", _index: { _unique: true, _primary: true }, _immutable: true };
    schema._created_at = { _type: "Date", _immutable: true };
    schema._updated_at = { _type: "Date" };
    // Reserve all valid logical names before allocating exceptional/internal names.
    const used = new Set<string>(), columns = new Map<string, string>();
    for (const name of Object.keys(schema)) {
        nativeString(name);
        if (name && Buffer.byteLength(name) <= 63) { used.add(name); columns.set(name, name); }
    }
    for (const name of Object.keys(schema)) if (!columns.has(name)) columns.set(name, identifier(name, used));
    const rowKey = identifier("_row_key", used), absent = identifier("_xpell_absent", used);
    const fields: PGField[] = Object.keys(schema).map(name => {
        const f = schema[name], type = String(f?._type ?? "").toLowerCase();
        if (["_required", "_immutable"].some(key => f?.[key] !== undefined && typeof f[key] !== "boolean")
            || f?._index != null && typeof f._index !== "boolean" && (typeof f._index !== "object" || Array.isArray(f._index))
            || f?._index && typeof f._index === "object" && (Object.keys(f._index).some(key => !["_unique", "_primary", "_enum"].includes(key))
                || ["_unique", "_primary"].some(key => f._index[key] !== undefined && typeof f._index[key] !== "boolean"))
            || name === "_id" && !["string", "objectid"].includes(type)) throw pgError("SCHEMA_UNSUPPORTED");
        const sql = ["string", "objectid", "hash"].includes(type) ? "TEXT"
            : type === "date" ? "TIMESTAMPTZ(3)" : type === "number" ? "DOUBLE PRECISION"
            : ["boolean", "bool"].includes(type) ? "BOOLEAN" : ["array", "object"].includes(type) ? "JSONB" : "";
        if (!sql || !name || sql === "JSONB" && f._index) throw pgError("SCHEMA_UNSUPPORTED");
        const indexed = ["_id", "_created_at", "_updated_at"].includes(name) || !!f._index;
        const bound = Number.isSafeInteger(f._max_length) && f._max_length > 0 && f._max_length <= 512 ? f._max_length * 4 : undefined;
        return { _name: name, _column: columns.get(name)!, _type: type, _sql: sql,
            _indexed: indexed, _unique: name === "_id" || f._index?._unique === true,
            _required: ["_id", "_created_at", "_updated_at"].includes(name) || f._required === true,
            _immutable: name === "_id" || name === "_created_at" || f._immutable === true,
            ...(sql === "TEXT" && bound ? { _bounded_bytes: bound } : {}),
            ...(sql === "TEXT" && indexed && !bound ? { _digest: identifier("_xpell_" + name + "_sha256", used) } : {}) };
    });
    const fallback = definition._id ?? definition._name;
    const result: PGLayout = { _definition: JSON.parse(JSON.stringify(definition)), _schema: schema, _fields: fields,
        _table: table ?? identifier(String(fallback), new Set(reservedTables)), _identity: identity,
        _definition_hash: definitionDigest(definition), _layout_hash: "", _append_only: definition._storage?._append_only === true,
        _row_key: rowKey, _absent: absent };
    result._layout_hash = digest(canonicalJSON({ _codec: RELATIONAL_CODEC, _schema: schema, _fields: fields,
        _table: result._table, _row_key: rowKey, _absent: absent, _append_only: result._append_only }));
    return result;
}
function nativeJSON(value: any) {
    const active = new Set<object>(), stack: { value: any; exit?: boolean }[] = [{ value }];
    while (stack.length) {
        const item = stack.pop()!, v = item.value;
        if (item.exit) { active.delete(v); continue; }
        if (typeof v === "string") { nativeString(v); continue; }
        if (v === null || typeof v === "boolean" || typeof v === "number" && Number.isFinite(v)) continue;
        if (!v || typeof v !== "object" || !Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v)) || active.has(v)) throw pgError("VALUE");
        active.add(v); stack.push({ value: v, exit: true });
        if (Array.isArray(v)) for (const child of v) stack.push({ value: child });
        else for (const key of Object.keys(v)) { nativeString(key); stack.push({ value: v[key] }); }
    }
}
function nativeDate(value: any): string {
    const date = new Date(value), ms = date.getTime();
    if (!Number.isFinite(ms) || ms < -210866803200000) throw pgError("VALUE_RANGE");
    return date.toISOString();
}
export function recordColumns(layout: PGLayout) { return [...layout._fields.map(f => f._column), layout._absent]; }
export function recordValues(layout: PGLayout, record: any) {
    return [...layout._fields.map(f => {
        const value = record[f._name];
        if (f._required && value == null) throw pgError("REQUIRED");
        return projected(f, value);
    }), layout._fields.filter(f => !Object.hasOwn(record, f._name)).map(f => f._name)];
}
/** Epoch projection avoids global pg parser changes and preserves full JS millisecond precision. */
export function recordSelect(layout: PGLayout): string {
    return [quote(layout._row_key), ...layout._fields.map(f => f._type === "date"
        ? `(extract(epoch FROM ${quote(f._column)}) * 1000)::text AS ${quote(f._column)}` : quote(f._column)), quote(layout._absent),
        ...layout._fields.filter(f => f._digest).map(f => quote(f._digest!))].join(",");
}
export function decodeRecord(layout: PGLayout, row: Record<string, any>): Record<string, any> {
    const absent = row[layout._absent];
    if (!Array.isArray(absent) || absent.some(n => typeof n !== "string" || !layout._fields.some(f => f._name === n && !f._required)) || new Set(absent).size !== absent.length) throw pgError("RECORD");
    const out: Record<string, any> = Object.create(null);
    for (const name of ["_id", "_created_at", "_updated_at", ...Object.keys(layout._schema).filter(n => !["_id", "_created_at", "_updated_at"].includes(n))]) {
        const f = layout._fields.find(f => f._name === name)!, raw = row[f._column];
        if (absent.includes(name)) { if (raw !== null || f._digest && row[f._digest] !== null) throw pgError("RECORD"); continue; }
        if (raw === undefined || f._required && raw === null) throw pgError("REQUIRED");
        if (raw !== null && f._type === "date" && !Number.isSafeInteger(Number(raw))) throw pgError("VALUE_RANGE");
        const value = raw === null ? null : f._type === "date" ? nativeDate(Number(raw)) : raw;
        if (canonicalJSON(normalizeScalar(layout, name, value)) !== canonicalJSON(value)) throw pgError("RECORD");
        if (f._digest) {
            const actual = row[f._digest], expected = value === null ? null : createHash("sha256").update(value, "utf8").digest();
            if (expected === null ? actual !== null : !Buffer.isBuffer(actual) || !expected.equals(actual)) throw pgError("PROJECTION_MISMATCH");
        }
        out[name] = value;
    }
    return JSON.parse(JSON.stringify(out));
}

export function normalizeScalar(layout: PGLayout, name: string, value: any): any {
    const field = layout._schema[name], type = String(field._type).toLowerCase();
    if (value === null) { if (field._required) throw pgError("REQUIRED"); return null; }
    let out: any;
    if (["string", "objectid"].includes(type)) {
        out = nativeString(String(value ?? ""));
        if (field._max_length && out.length > field._max_length) out = out.substring(0, field._max_length);
        if (field._min_length && out.length < field._min_length || field._pattern && !new RegExp(field._pattern).test(out)) throw pgError("VALUE");
    } else if (type === "number") {
        out = Number(value);
        if (!Number.isFinite(out) || field._min != null && out < field._min || field._max != null && out > field._max) throw pgError("VALUE");
    } else if (type === "date") {
        out = nativeDate(value);
    } else if (["boolean", "bool"].includes(type)) out = value === true || value === "true" || value === 1;
    else if (type === "hash") { if (typeof value !== "string") throw pgError("VALUE"); out = nativeString(value); }
    else {
        if (type === "array" ? !Array.isArray(value) : !value || typeof value !== "object" || Array.isArray(value)) throw pgError("VALUE");
        nativeJSON(value); out = JSON.parse(JSON.stringify(value));
    }
    if (field._enum && !field._enum.includes(out)) throw pgError("VALUE");
    return out;
}

export async function prepareRecord(layout: PGLayout, input: any, previous?: any) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw pgError("VALUE");
    const keys = Object.keys(input);
    if (previous && !keys.length) throw pgError("VALUE");
    for (const key of keys) {
        if (!Object.hasOwn(layout._schema, key)) throw pgError("UNKNOWN_FIELD");
        if (previous && (layout._fields.find(f => f._name === key)!._immutable || input[key] == null)) throw pgError("IMMUTABLE_OR_NULL");
    }
    const out: any = previous ? JSON.parse(JSON.stringify(previous)) : Object.create(null);
    for (const name of Object.keys(layout._schema)) {
        const field = layout._schema[name];
        const supplied = Object.hasOwn(input, name);
        if (!supplied && (previous || !Object.hasOwn(field, "_default"))) {
            if (!previous && field._required && !["_id", "_created_at", "_updated_at"].includes(name)) throw pgError("REQUIRED");
            continue;
        }
        let value = normalizeScalar(layout, name, supplied ? input[name] : field._default);
        if (String(field._type).toLowerCase() === "hash" && value !== null && !/^\$2[aby]\$/.test(value)) value = await bcrypt.hash(value, 10);
        out[name] = value;
    }
    if (!previous) {
        out._id ||= randomUUID();
        const now = new Date().toISOString(); out._created_at ??= now; out._updated_at ??= now;
    } else out._updated_at = new Date().toISOString();
    if (previous) return JSON.parse(JSON.stringify(out));
    const ordered: any = { _id: out._id, _created_at: out._created_at, _updated_at: out._updated_at };
    for (const name of Object.keys(layout._schema)) if (Object.hasOwn(out, name)) ordered[name] = out[name];
    return JSON.parse(JSON.stringify(ordered));
}

export function projected(field: PGField, value: any): any {
    if (value === undefined || value === null) return null;
    if (field._sql === "JSONB") { nativeJSON(value); return JSON.stringify(value); }
    if (field._type === "date") {
        const iso = nativeDate(value), year = new Date(iso).getUTCFullYear();
        return year <= 0 ? String(1 - year).padStart(4, "0") + iso.slice(iso.indexOf("-", 1)).replace(/Z$/, "+00 BC") : iso.replace(/^\+/, "");
    }
    return field._sql === "TEXT" ? nativeString(String(value)) : value;
}

export function filterValue(layout: PGLayout, field: PGField, value: any): any {
    const type = field._type;
    const out = ["boolean", "bool"].includes(type) ? value === true || value === "true" || value === 1
        : type === "date" ? nativeDate(value) : type === "number" ? Number(value) : nativeString(String(value ?? ""));
    if (type === "number" && !Number.isFinite(out)) throw pgError("VALUE");
    return type === "date" ? out : projected(field, out);
}
