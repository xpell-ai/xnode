import bcrypt from "bcryptjs";
import { XError } from "@xpell/core";
import { _xu } from "@xpell/node-core";
import XDBObject from "../XDB/XDBObject.js";
import type {
    EntityAggregationRequest,
    EntityAggregationResult,
    EntityProvider,
    EntityProviderCapability,
    EntityProviderCapabilityName,
    EntityProviderConstructionOptions,
    EntityProviderDisposeResult,
    EntityProviderFindOptions,
    EntityPhysicalIdentity,
    EntityProviderType
} from "./EntityProvider.js";
import {
    aggregateEntityRecords,
    unsupportedEntityProviderCapabilityError
} from "./EntityProvider.js";
import { MongoConnections } from "./MongoConnectionManager.js";

const MONGO_HASH_FILTER_MAX_RECORDS = 25;

export type MongoEntityProviderOptions = EntityProviderConstructionOptions;

export class MongoEntityProvider implements EntityProvider {
    readonly _provider: EntityProviderType = "mongo";
    readonly _provider_type = "mongo-entity";
    readonly _physical_entity_name: string;

    private _definition: any;
    private readonly _physical_identity: EntityPhysicalIdentity;
    private _schema: Record<string, any> = {};
    private _xdb_object!: XDBObject;
    private _connection_name = "default";
    private _model_name: string;
    private _collection_name: string;
    private _index_signature?: string;

    constructor(opts: MongoEntityProviderOptions) {
        this._definition = opts._definition;
        this._schema = this.normalizeRuntimeSchema(opts._definition?._schema ?? {});
        this._physical_identity = opts._physical_identity;
        this._physical_entity_name =
            this._physical_identity._physical_entity_name;
        this._model_name =
            this.resolveModelName();
        this._collection_name =
            this._physical_entity_name;
    }

    async init() {
        await this.syncSchema(this._definition);
    }

    private resolveConnectionName(definition: any) {
        const configured =
            definition?._storage?._mongo?._connection ??
            definition?._storage?._connection ??
            "default";

        return String(configured || "default")
            .trim()
            .toLowerCase();
    }

    private resolveModelName() {
        return `xpell_mongo_entity_${this._physical_entity_name}`
            .replace(/[^A-Za-z0-9_]/g, "_");
    }

    private fieldType(field: any): string {
        return String(field?._type ?? "").trim().toLowerCase();
    }

    private normalizeRuntimeSchema(schema: Record<string, any>) {
        const normalized =
            this.cloneJsonValue(schema ?? {});

        for (const name of ["_created_at", "_updated_at"]) {
            if (!Object.hasOwn(normalized, name)) continue;
            const field = normalized[name];
            if (!_xu.is_plain_object(field) || this.fieldType(field) !== "date" ||
                field._immutable !== undefined && typeof field._immutable !== "boolean" ||
                name === "_created_at" && field._immutable === false ||
                name === "_updated_at" && field._immutable === true) {
                throw this.providerError("E_ENTITY_MONGO_SCHEMA_UNSUPPORTED",
                    "Canonical timestamp fields require Date types and compatible immutability", { _field: name });
            }
        }

        if (!Object.prototype.hasOwnProperty.call(normalized, "_id")) {
            normalized._id = {
                _type: "ObjectId",
                _required: false,
                _index: {
                    _unique: true,
                    _primary: true
                },
                _immutable: true
            };
        }

        if (!Object.prototype.hasOwnProperty.call(normalized, "_created_at")) {
            normalized._created_at = {
                _type: "Date",
                _required: false,
                _immutable: true
            };
        }

        if (!Object.prototype.hasOwnProperty.call(normalized, "_updated_at")) {
            normalized._updated_at = {
                _type: "Date",
                _required: false
            };
        }

        return normalized;
    }

    private mongoTypeForField(fieldName: string, field: any) {
        const type = this.fieldType(field);

        if (fieldName === "_id") {
            return String;
        }

        if (type === "string" || type === "objectid" || type === "hash") {
            return String;
        }

        if (type === "number") {
            return Number;
        }

        if (type === "boolean" || type === "bool") {
            return Boolean;
        }

        if (type === "date") {
            return Date;
        }

        if (type === "array") {
            return Array;
        }

        if (type === "object") {
            return Object;
        }

        throw new XError(
            "E_ENTITY_MONGO_SCHEMA_UNSUPPORTED",
            `Mongo entity provider does not support field type '${field?._type}'`,
            {
                _meta: {
                    _field:
                        fieldName,
                    _type:
                        field?._type
                }
            }
        );
    }

    private translateSchema(schema: Record<string, any>) {
        const mongoSchema: Record<string, any> = {};
        const indexes: Array<{ keys: Record<string, 1 | -1>; options?: any }> = [];

        for (const [fieldName, field] of Object.entries(schema)) {
            const entry: Record<string, any> = {
                type:
                    this.mongoTypeForField(fieldName, field)
            };
            if (this.fieldType(field) === "number") {
                // Also validate the final Mongoose-cast value, not only the supplied value.
                entry.validate = { validator: (value: any) => value == null || Number.isFinite(value),
                    message: "Numeric values must be finite" };
            }

            if (field?._required === true) {
                entry.required = true;
            }

            if (Object.prototype.hasOwnProperty.call(field ?? {}, "_default")) {
                entry.default = field._default;
            }

            if (field?._immutable === true) {
                entry.immutable = true;
            }

            if (Array.isArray(field?._enum)) {
                entry.enum = field._enum;
            }

            if (typeof field?._min === "number") {
                entry.min = field._min;
            }

            if (typeof field?._max === "number") {
                entry.max = field._max;
            }

            if (typeof field?._min_length === "number") {
                entry.minlength = field._min_length;
            }

            if (typeof field?._max_length === "number") {
                entry.maxlength = field._max_length;
            }

            if (typeof field?._pattern === "string") {
                entry.match = new RegExp(field._pattern);
            }

            if (this.fieldType(field) === "hash") {
                entry._xhash = true;
            }

            mongoSchema[fieldName] = entry;

            // MongoDB owns the built-in unique _id index.
            if (fieldName !== "_id" && field?._index) {
                const indexDef =
                    typeof field._index === "object"
                        ? field._index
                        : {};
                indexes.push({
                    keys: {
                        [fieldName]:
                            1
                    },
                    options: {
                        ...(indexDef?._unique === true
                            ? {
                                unique:
                                    true
                            }
                            : {})
                    }
                });
            }
        }

        return {
            _schema:
                mongoSchema,
            _indexes:
                indexes
        };
    }

    async syncSchema(definition: any) {
        const schema = this.normalizeRuntimeSchema(definition?._schema ?? {});
        const translated = this.translateSchema(schema);
        const signature = this.indexSignature(translated._indexes.map(index => ({ key: index.keys, ...index.options })));
        const connectionName = this.resolveConnectionName(definition);
        if (this._xdb_object && (signature !== this._index_signature || connectionName !== this._connection_name)) {
            throw this.providerError("E_ENTITY_MONGO_SCHEMA_MISMATCH", "Mongo index or connection metadata requires an explicit migration");
        }
        const connection = await MongoConnections.connect(connectionName);
        const object =
            new XDBObject({
                _name:
                    this._physical_entity_name,
                _schema:
                    translated._schema,
                _indexes:
                    translated._indexes,
                _mongoose_connection:
                    connection,
                _model_name:
                    this._model_name,
                _collection_name:
                    this._collection_name,
                _throw_on_model_error:
                    true,
                _timestamps: false,
                _auto_index: false
            } as any);
        const model = object._model;
        await model.init(); // No implicit collection/index creation for this provider.
        const db = connection.db!;
        let created = false;
        if (!await db.listCollections({ name: this._collection_name }, { nameOnly: true }).next()) {
            try { await db.createCollection(this._collection_name); created = true; }
            catch (error: any) { if (error?.code !== 48) throw this.normalizeMongoError(error); }
        }
        if (created) await model.createIndexes();
        const collection = db.collection(this._collection_name);
        const indexes = await collection.listIndexes().toArray();
        if (this.indexSignature(indexes) !== this.indexSignature([{ key: { _id: 1 } },
            ...translated._indexes.map(index => ({ key: index.keys, ...index.options }))])) {
            throw this.providerError("E_ENTITY_MONGO_SCHEMA_MISMATCH", "Mongo native indexes do not match declared indexes");
        }
        // Old camelCase documents cannot satisfy canonical timestamp queries. Never repair them implicitly.
        if (await collection.findOne({ $or: [{ createdAt: { $exists: true } }, { updatedAt: { $exists: true } },
            { _created_at: { $not: { $type: "date" } } }, { _updated_at: { $not: { $type: "date" } } }] }, { projection: { _id: 1 } })) {
            throw this.providerError("E_ENTITY_MONGO_SCHEMA_MISMATCH", "Mongo records require an explicit canonical timestamp migration");
        }
        this._definition = definition;
        this._schema = schema;
        this._connection_name = connectionName;
        this._index_signature = signature;
        this._xdb_object = object;
    }

    private indexSignature(indexes: any[]) {
        return JSON.stringify(indexes.map(index => ({ key: Object.entries(index.key),
            unique: Object.keys(index.key).length === 1 && index.key._id === 1 || index.unique === true,
            sparse: index.sparse === true, partial: index.partialFilterExpression ?? null,
            collation: index.collation ?? null, ttl: index.expireAfterSeconds ?? null,
            hidden: index.hidden === true })).map(index => JSON.stringify(index)).sort());
    }

    private cloneJsonValue(value: any): any {
        try {
            return JSON.parse(JSON.stringify(value, (_key, item) => {
                if ((typeof item === "number" || item instanceof Number) && !Number.isFinite(Number(item))) {
                    throw this.providerError("E_ENTITY_MONGO_INPUT_NUMBER", "Numeric values must be finite");
                }
                return item;
            }));
        } catch (error) {
            if (error instanceof XError) throw error;
            throw this.providerError("E_ENTITY_MONGO_INPUT_VALUE", "Input must be JSON-compatible");
        }
    }

    private prepareInput(data: any, update = false) {
        if (!_xu.is_plain_object(data) || update && !Object.keys(data).length) {
            throw this.providerError("E_ENTITY_MONGO_INPUT_VALUE", "Expected a plain record with declared fields");
        }
        for (const key of Object.keys(data)) {
            if (!Object.hasOwn(this._schema, key) || key.startsWith("$") || key.includes(".")) {
                throw this.providerError("E_ENTITY_MONGO_INPUT_FIELD", "Input contains an undeclared or unsupported field");
            }
            if (update && (this._schema[key]?._immutable === true || key === "_id" || key === "_created_at")) {
                throw this.providerError("E_ENTITY_MONGO_INPUT_IMMUTABLE", "Immutable fields cannot be updated");
            }
            if (update && data[key] == null) {
                throw this.providerError("E_ENTITY_MONGO_INPUT_VALUE", "Update values cannot be null or undefined");
            }
        }
        const out: Record<string, any> = Object.create(null);
        for (const [key, field] of Object.entries(this._schema)) {
            const supplied = Object.hasOwn(data, key);
            if (!supplied && (update || !Object.hasOwn(field, "_default"))) {
                if (!update && field?._required === true && !["_id", "_created_at", "_updated_at"].includes(key)) {
                    throw this.providerError("E_ENTITY_MONGO_VALIDATION", "Required input is missing");
                }
                continue;
            }
            const value = supplied ? data[key] : field._default;
            const type = this.fieldType(field);
            if (value == null) {
                if (field?._required || ["_id", "_created_at", "_updated_at"].includes(key)) {
                    throw this.providerError("E_ENTITY_MONGO_VALIDATION", "Required input cannot be null");
                }
                out[key] = value; continue;
            }
            if (type === "number") {
                let number: number;
                try { number = Number(value); } catch { number = NaN; }
                if (!Number.isFinite(number)) throw this.providerError("E_ENTITY_MONGO_INPUT_NUMBER", "Numeric values must be finite");
            }
            if (type === "array" || type === "object") {
                if (type === "array" ? !Array.isArray(value) : !_xu.is_plain_object(value)) {
                    throw this.providerError("E_ENTITY_MONGO_INPUT_VALUE", "Invalid JSON field type");
                }
                out[key] = this.cloneJsonValue(value);
            } else out[key] = value;
        }
        return out;
    }

    private normalizeRawRecord(raw: any) {
        if (!raw) {
            return raw;
        }

        const record: Record<string, any> = {};

        for (const fieldName of Object.keys(this._schema)) {
            if (fieldName === "_created_at" || fieldName === "_updated_at") {
                continue;
            }

            const prefixed =
                fieldName.startsWith("_")
                    ? fieldName
                    : `_${fieldName}`;

            const value =
                raw[fieldName] !== undefined
                    ? raw[fieldName]
                    : raw[prefixed];

            if (value !== undefined) {
                record[fieldName] = value;
            }
        }

        record._created_at =
            raw._created_at ??
            raw.createdAt;
        record._updated_at =
            raw._updated_at ??
            raw.updatedAt;

        delete record.__v;
        delete (record as any)._doc;
        delete (record as any).$__;

        return JSON.parse(JSON.stringify(record));
    }

    private normalizeRawRecords(records: any[]) {
        return records.map((record) =>
            this.normalizeRawRecord(record)
        );
    }

    private translateSort(options: EntityProviderFindOptions) {
        const sort = options._sort;
        if (sort !== undefined && !_xu.is_plain_object(sort)) {
            throw this.providerError("E_ENTITY_MONGO_QUERY_UNSUPPORTED", "Invalid sort specification");
        }
        const field = sort ? String(sort._sort_by ?? "").trim() : "_created_at";
        if (!Object.hasOwn(this._schema, field) || ["array", "object", "hash"].includes(this.fieldType(this._schema[field]))) {
            throw this.providerError("E_ENTITY_MONGO_QUERY_UNSUPPORTED", "Sort requires a declared scalar field");
        }
        const direction: 1 | -1 = sort ? String(sort._sort_order ?? "asc").toLowerCase() === "desc" ? -1 : 1
            : options._reverse_order ? -1 : 1;
        return { [field]: direction, ...(field === "_id" ? {} : { _id: direction }) };
    }

    private translateFilter(filter: any = {}, mutation = false) {
        if (!_xu.is_plain_object(filter) || mutation && !Object.keys(filter).length) {
            throw this.providerError("E_ENTITY_MONGO_QUERY_UNSUPPORTED", "Expected an explicit non-empty mutation filter or a plain query");
        }
        const out: Record<string, any> = Object.create(null);
        const scalar = (value: any) => value === null || typeof value === "string" || typeof value === "boolean" ||
            typeof value === "number" && Number.isFinite(value) || value instanceof Date && Number.isFinite(value.getTime());
        const operators: Record<string, string> = { _eq: "$eq", _equals: "$eq", "=": "$eq", _gt: "$gt", ">": "$gt",
            _gte: "$gte", ">=": "$gte", _lt: "$lt", "<": "$lt", _lte: "$lte", "<=": "$lte", _in: "$in" };
        for (const [field, value] of Object.entries(filter)) {
            if (!Object.hasOwn(this._schema, field) || field.startsWith("$") || field.includes(".") ||
                ["array", "object"].includes(this.fieldType(this._schema[field]))) {
                throw this.providerError("E_ENTITY_MONGO_QUERY_UNSUPPORTED", "Query requires declared scalar fields");
            }
            if (scalar(value)) { out[field] = value; continue; }
            if (!_xu.is_plain_object(value) || Object.keys(value).length !== 1) {
                throw this.providerError("E_ENTITY_MONGO_QUERY_UNSUPPORTED", "Expected one portable operator per field");
            }
            const [operator, operand] = Object.entries(value)[0];
            if (!Object.hasOwn(operators, operator) || (operator === "_in"
                ? !Array.isArray(operand) || !operand.every(scalar) : !scalar(operand))) {
                throw this.providerError("E_ENTITY_MONGO_QUERY_UNSUPPORTED", "Unsupported query operator or operand");
            }
            out[field] = { [operators[operator]]: operand };
        }
        return out;
    }

    private providerError(
        code: string,
        message: string,
        meta: Record<string, any> = {}
    ) {
        return new XError(
            code,
            message,
            {
                _meta: {
                    _provider:
                        this._provider,
                    _provider_type:
                        this._provider_type,
                    _physical_entity_name:
                        this._physical_entity_name,
                    ...meta
                }
            }
        );
    }

    private normalizeMongoError(err: any) {
        if (err instanceof XError) {
            return err;
        }

        if (
            err?.code === 11000 ||
            err?.name === "MongoServerError" &&
            String(err?.message ?? "").includes("duplicate key")
        ) {
            return this.providerError(
                "E_ENTITY_MONGO_CONSTRAINT",
                "Mongo unique constraint failed",
                {
                    _mongo_code:
                        err?.code,
                    _key_pattern:
                        err?.keyPattern
                }
            );
        }

        if (err?.name === "ValidationError") {
            return this.providerError(
                "E_ENTITY_MONGO_VALIDATION",
                "Mongo validation failed",
                {
                    _errors:
                        err?.errors
                            ? Object.keys(err.errors)
                            : undefined
                }
            );
        }

        if (err?.name === "CastError") {
            return this.providerError(
                "E_ENTITY_MONGO_CAST",
                "Mongo cast failed",
                {
                    _path:
                        err?.path,
                    _kind:
                        err?.kind
                }
            );
        }

        return err;
    }

    async add(data: any) {
        const input = this.prepareInput(data);
        const now = new Date().toISOString();
        input._created_at ??= now;
        input._updated_at ??= now;

        if (!input._id) {
            input._id = _xu.guid();
        }

        try {
            return this.normalizeRawRecord(
                await this._xdb_object.addRaw(
                    input,
                    {
                        _preserve_id:
                            true,
                        _no_ignore:
                            true
                    }
                )
            );
        } catch (err) {
            throw this.normalizeMongoError(err);
        }
    }

    async get(id: string) {
        return this.normalizeRawRecord(
            await this._xdb_object.findOneRaw(
                {
                    _id:
                        id
                },
                {
                    _no_ignore:
                        true
                }
            )
        );
    }

    async find(query: any = {}, options: EntityProviderFindOptions = {}) {
        const filter =
            this.translateFilter(query);

        const skip =
            options._skip ?? 0;

        const limit =
            options._limit ?? 100000;

        if (!Number.isSafeInteger(skip) || skip < 0 || !Number.isSafeInteger(limit) || limit < 0) {
            throw this.providerError("E_ENTITY_MONGO_QUERY_UNSUPPORTED", "Pagination requires non-negative safe integers");
        }
        const sort = this.translateSort(options);
        const data = limit === 0 ? [] :
            this.normalizeRawRecords(
                await this._xdb_object.findRaw(
                    filter,
                    {
                        _skip:
                            skip,
                        _limit:
                            limit,
                        _sort:
                            sort,
                        _no_ignore:
                            true
                    }
                )
            );

        return {
            _meta: {
                _name:
                    this._physical_identity._logical_entity_id,
                _skip:
                    skip,
                _limit:
                    limit,
                _total_records:
                    await this.count(query),
                _records:
                    data.length,
                ...(options._include_schema
                    ? {
                        _schema:
                            this._schema
                    }
                    : {})
            },
            _data:
                data,
            _vectors_ids:
                {},
            _matrices:
                {}
        };
    }

    async count(query: any = {}) {
        return await this._xdb_object.countRaw(
            this.translateFilter(query)
        );
    }

    async update(filter: any, updates: any) {
        const translated = this.translateFilter(filter, true);
        const prepared = this.prepareInput(updates, true);
        prepared._updated_at = new Date().toISOString();
        try {
            const result = await this._xdb_object.updateManyRaw(translated, prepared,
                { _no_ignore: true, _run_validators: true });

            return {
                ...result,
                _updated:
                    Number(result?._modified ?? 0)
            };
        } catch (err) {
            throw this.normalizeMongoError(err);
        }
    }

    async delete(filter: any) {
        return await this._xdb_object.deleteManyRaw(
            this.translateFilter(filter, true)
        );
    }

    getSchema() {
        return this._definition;
    }

    getRecords(result: any): any[] {
        return Array.isArray(result?._data)
            ? result._data
            : [];
    }

    getRecordCount(result: any): number {
        return this.getRecords(result).length;
    }

    async applyHashFilter(result: any, hash_filter: any) {
        if (
            hash_filter === undefined ||
            hash_filter === null
        ) {
            return result;
        }

        this.assertCapability("hash-verification");

        if (
            typeof hash_filter !== "object" ||
            Array.isArray(hash_filter)
        ) {
            throw new Error("_hash_filter must be an object");
        }

        const records =
            this.getRecords(result);

        if (records.length > MONGO_HASH_FILTER_MAX_RECORDS) {
            throw new XError(
                "E_ENTITY_MONGO_HASH_FILTER_UNBOUNDED",
                "Mongo Hash field verification requires a bounded result set",
                {
                    _meta: {
                        _records:
                            records.length,
                        _max_records:
                            MONGO_HASH_FILTER_MAX_RECORDS
                    }
                }
            );
        }

        const entries =
            Object.entries(hash_filter);

        if (entries.length === 0) {
            return result;
        }

        const filtered_data = [];

        for (const record of records) {
            let matches =
                true;

            for (const [fieldName, plainText] of entries) {
                if (typeof plainText !== "string") {
                    throw new Error(`_hash_filter.${fieldName} must be a string`);
                }

                const field =
                    this._schema?.[fieldName];

                if (!field) {
                    throw new Error(`Field ${fieldName} not in schema`);
                }

                if (this.fieldType(field) !== "hash") {
                    throw new Error(`Field ${fieldName} is not a Hash field`);
                }

                const hash =
                    record?.[fieldName];

                if (
                    typeof hash !== "string" ||
                    !await bcrypt.compare(plainText, hash)
                ) {
                    matches = false;
                    break;
                }
            }

            if (matches) {
                filtered_data.push(record);
            }
        }

        result._data =
            filtered_data;

        if (result._meta) {
            result._meta._records =
                filtered_data.length;
            result._meta._total_records =
                filtered_data.length;
        }

        return result;
    }

    async aggregate(
        request: EntityAggregationRequest
    ): Promise<EntityAggregationResult> {
        this.assertCapability("aggregation");

        return aggregateEntityRecords(request);
    }

    getCapabilities(): EntityProviderCapability[] {
        return [
            {
                _name: "hash-verification",
                _supported: true,
                _description: "Verify Mongo-backed Hash fields against plain text values after bounded filtering."
            },
            {
                _name: "aggregation",
                _supported: true,
                _description: "Aggregate record arrays using EntityManager-compatible operators.",
                _operators: ["sum"]
            },
            {
                _name: "transactions",
                _supported: false,
                _reason: "MongoEntityProvider V1 does not expose transaction boundaries."
            },
            {
                _name: "operation-atomic-writes",
                _supported: false,
                _reason: "Mongo multi-record writes do not expose an operation-level atomicity guarantee."
            },
            {
                _name: "persistent-storage",
                _supported: true,
                _description: "Persist records through a named Mongoose connection."
            },
            {
                _name: "server-side-pagination",
                _supported: true,
                _description: "Push sort, skip, and limit into the Mongo query."
            },
            {
                _name: "exact-count",
                _supported: true,
                _description: "Use countDocuments independently of find page limits."
            },
            {
                _name: "unique-scalar-indexes",
                _supported: true,
                _description: "Translate schema-declared unique scalar indexes to Mongo indexes."
            },
            {
                _name: "query-operators",
                _supported: true,
                _description: "Supports a bounded portable filter subset translated to Mongo filters.",
                _operators: [
                    "=",
                    "_eq",
                    "_equals",
                    ">",
                    ">=",
                    "<",
                    "<=",
                    "_gt",
                    "_gte",
                    "_lt",
                    "_lte",
                    "_in"
                ]
            },
            {
                _name: "runtime-entity-handle",
                _supported: true,
                _description: "Expose the wrapped XDBObject for internal diagnostics."
            },
            {
                _name: "physical-unregister",
                _supported: false,
                _reason: "Mongo provider dispose preserves collections and shared connections."
            }
        ];
    }

    getCapability(
        name: EntityProviderCapabilityName
    ): EntityProviderCapability {
        return this.getCapabilities().find(
            (capability) => capability._name === name
        ) ?? {
            _name:
                name,
            _supported:
                false,
            _reason:
                "Unknown entity provider capability."
        };
    }

    assertCapability(
        name: EntityProviderCapabilityName
    ): EntityProviderCapability {
        const capability =
            this.getCapability(name);

        if (!capability._supported) {
            throw unsupportedEntityProviderCapabilityError(
                this,
                name
            );
        }

        return capability;
    }

    getPhysicalIdentity(): EntityPhysicalIdentity {
        return {
            ...this._physical_identity,
            _logical_entity_id:
                String(this._physical_identity._logical_entity_id ?? ""),
            _physical_entity_name:
                this._physical_entity_name,
            _provider:
                this._provider,
            _provider_type:
                this._provider_type
        };
    }

    getRuntimeEntityHandle() {
        this.assertCapability("runtime-entity-handle");

        return this._xdb_object;
    }

    async dispose(): Promise<EntityProviderDisposeResult> {
        return {
            _disposed: true,
            _physical_unregistered: false,
            _xdb_unregistered: false
        };
    }
}
