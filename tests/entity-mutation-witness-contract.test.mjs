import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as sdk from '../dist/index.js';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';
import { captureMutationManifestV1, captureMutationUnitV1, mutationDecimal64V1 } from '../dist/XEntityManager/EntityMutationWitness.js';

const prefix = 'E_ENTITY_MUTATION_WITNESS_';
const code = suffix => e => e?._code === prefix + suffix && e.message === prefix + suffix;
const sha = 'a'.repeat(64), id = 'ABCDEFAB-1234-1234-1234-ABCDEFABCDEF';
const scope = { _app_id: 'witness-g1', _env: 'test' };
const manifest = (names = ['effects']) => ({ _contract: 'entity-mutation-witness-v1', _version: 1,
  _scope: { ...scope }, _definitions_sha256: sha,
  _entities: names.map(_entity => {
    const p = sdk.resolve_entity_scope_identity({ ...scope, _entity_id: _entity, _provider: 'sqlite' });
    return { _entity, _physical_identity: p._physical_identity, _physical_entity_name: p._physical_entity_name,
      _table: _entity, _definition_sha256: sha, _append_only: false, _writer_policy: 'unit-only' };
  }).sort((a, b) => a._physical_identity < b._physical_identity ? -1 : 1) });
const initialize = extra => ({ _manifest: manifest(), _target: { _backend: 'sqlite', _work_folder: '/unopened-g1-target' },
  _authorize_empty_store: true, ...extra });
const bind = extra => ({ _installation: Object.freeze({}), _manifest: manifest(), _expected_generation: id,
  _capacity_profile: 'standard-v1', _effect_entities: [{ _entity: 'effects', _write: true }], ...extra });
const unit = extra => ({ _unit_id: id, _valid_until: 10000,
  _records: [{ _entity: 'effects', _id: id, _expect: null, _create: { _id: id, label: 'synthetic' } }], ...extra });

test('protocol declaration is deeply frozen and distinguishes unqualified G1 runtime', () => {
  const c = sdk.ENTITY_MUTATION_WITNESS_CAPABILITIES_V1;
  assert.deepEqual(c, { _contract: 'entity-mutation-witness-v1', _version: 1, _backends: ['sqlite', 'postgresql'],
    _capacity_profiles: ['standard-v1', 'expanded-v1'], _read_profile: { _page_records: 100, _page_bytes: 65536,
      _observation_records: 1000, _observation_bytes: 65536, _live_observations: 4, _observation_max_ms: 10000 },
    _manifest_bytes: 65536, _commit_phase_max_ms: 5000 });
  for (const v of [c, c._backends, c._capacity_profiles, c._read_profile, sdk.ENTITY_MUTATION_WITNESS_RUNTIME_V1,
    sdk.ENTITY_MUTATION_WITNESS_RUNTIME_V1._backends]) assert.equal(Object.isFrozen(v), true);
  assert.equal(sdk.ENTITY_MUTATION_WITNESS_RUNTIME_V1._available, false);
  assert.deepEqual(sdk.ENTITY_MUTATION_WITNESS_RUNTIME_V1._backends, []);
  for (const name of ['captureMutationManifestV1', 'captureMutationUnitV1', 'mutationDecimal64V1',
    'refuseMutationCommandV1', 'registerMutationInstallationV1']) assert.equal(Object.hasOwn(sdk, name), false);
  assert.deepEqual(sdk.ENTITY_LOCAL_UNIT_CAPABILITIES._profiles, {
    'standard-v1': { _records: 8, _writes: 4, _entities: 8, _bytes: 65536 },
    'expanded-v1': { _records: 10, _writes: 5, _entities: 8, _bytes: 65536 } });
});

test('valid SQLite initialization stays unavailable and performs no target I/O', async t => {
  const folder = mkdtempSync(path.join(tmpdir(), 'witness-g1-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const target of [folder, path.join(folder, 'must-not-exist')]) {
    await assert.rejects(sdk.initializeEntityMutationWitnessV1(initialize({ _target: { _backend: 'sqlite', _work_folder: target } })), code('UNAVAILABLE'));
  }
  assert.deepEqual(readdirSync(folder), []); assert.equal(existsSync(path.join(folder, 'must-not-exist')), false);
});

const pgInitialize = () => {
  const m = manifest(), p = sdk.resolve_entity_scope_identity({ ...scope, _entity_id: 'effects', _provider: 'postgresql' });
  return initialize({ _manifest: m, _target: { _backend: 'postgresql', _owner_role: 'mw_owner', _backup_role: 'mw_backup', _verification_role: 'mw_verify',
    _maintenance: { _runtime_role: 'mw_runtime', _entities: [{ _definition: { _id: 'effects', _schema: {} }, _physical_identity: p }],
      _connection: { _connection_string_env: 'G1_MISSING_CONNECTION_SECRET', _database: 'g1_unopened', _schema: 'g1_unopened',
        _expected_store_id: id, _expected_inventory_sha256: sha, _tls: { _mode: 'verify', _ca_file: '/unopened-g1-ca' },
        _pool: { _max: 1, _max_waiting: 0 }, _timeouts: { _acquire_ms: 1 } } } } });
};
test('valid PostgreSQL structural DTO refuses without resolving absent credentials, CA file or server', async () => {
  assert.equal(process.env.G1_MISSING_CONNECTION_SECRET, undefined);
  await assert.rejects(sdk.initializeEntityMutationWitnessV1(pgInitialize()), code('UNAVAILABLE'));
  for (const change of [v => { v._target._maintenance._connection._pool._max = 65; },
    v => { v._target._maintenance._connection._tls._mode = 'disable'; },
    v => { v._target._owner_role = v._target._backup_role; },
    v => { v._target._maintenance._entities[0]._physical_identity._provider = 'sqlite'; },
    v => { v._target._maintenance._connection._connection_string = 'never echo secret'; },
    v => { v._target._maintenance._entities[0]._physical_identity._logical_entity_id = '$unresolved'; }]) {
    const value = pgInitialize(); change(value);
    await assert.rejects(sdk.initializeEntityMutationWitnessV1(value), code('INPUT'));
  }
});

test('manifest capture is immutable, detached, scope-exact and supports coverage beyond effect capacity', async () => {
  const original = manifest(Array.from({ length: 22 }, (_, n) => `table-${n}`));
  const captured = captureMutationManifestV1(original);
  original._entities[0]._writer_policy = 'read-only';
  assert.equal(captured._entities[0]._writer_policy, 'unit-only');
  for (const v of [captured, captured._scope, captured._entities, captured._entities[0]]) assert.equal(Object.isFrozen(v), true);
  await assert.rejects(sdk.initializeEntityMutationWitnessV1(initialize({ _manifest: captured })), code('UNAVAILABLE'));
  const nullObject = Object.assign(Object.create(null), manifest());
  assert.equal(captureMutationManifestV1(nullObject)._scope._env, 'test');
});

test('manifest canonical UTF-8 byte ceiling is exact at 65536', async () => {
  const m = manifest();
  m._entities[0]._table += 'x'.repeat(65536 - Buffer.byteLength(JSON.stringify(m)));
  assert.equal(Buffer.byteLength(JSON.stringify(m)), 65536);
  await assert.rejects(sdk.initializeEntityMutationWitnessV1(initialize({ _manifest: m })), code('UNAVAILABLE'));
  m._entities[0]._table += 'x';
  await assert.rejects(sdk.initializeEntityMutationWitnessV1(initialize({ _manifest: m })), code('INPUT'));
});

const badManifestChanges = {
  'wrong contract': m => { m._contract = 'entity-local-unit'; },
  'unknown version': m => { m._version = 2; },
  'uppercase digest': m => { m._definitions_sha256 = 'A'.repeat(64); },
  'unknown manifest field': m => { m._source = 'unapproved'; },
  'normalized scope alias': m => { m._scope._env = 'TEST'; },
  'trimmed entity alias': m => { m._entities[0]._entity += ' '; },
  'empty coverage': m => { m._entities = []; },
  'duplicate physical identity': m => { m._entities.push({ ...m._entities[0], _entity: 'alias' }); },
  'duplicate table': m => { m._entities.push({ ...manifest(['second'])._entities[0], _table: m._entities[0]._table }); },
  'wrong physical name': m => { m._entities[0]._physical_entity_name = 'forged'; },
  'unknown policy': m => { m._entities[0]._writer_policy = 'caller-approved'; },
  'nonboolean append-only': m => { m._entities[0]._append_only = 1; },
  'oversized canonical bytes': m => { m._entities[0]._table = 'é'.repeat(33000); },
  'unsorted coverage': m => { m._entities = manifest(['first', 'second'])._entities.reverse(); },
};
for (const [name, change] of Object.entries(badManifestChanges)) test(`strict manifest rejection: ${name}`, async () => {
  const m = manifest(); change(m);
  await assert.rejects(sdk.initializeEntityMutationWitnessV1(initialize({ _manifest: m })), code('INPUT'));
});

test('initializer authorization, target and reserved-name DTOs are closed', async () => {
  for (const v of [initialize({ _authorize_empty_store: false }), initialize({ _sql: 'never execute' }),
    initialize({ _target: { _backend: 'sqlite', _work_folder: '/unopened', _repair: true } }),
    initialize({ _target: { _backend: 'mongodb', _work_folder: '/unopened' } }),
    initialize({ _manifest: { ...manifest(), _entities: [{ ...manifest()._entities[0], _table: 'entity_mutation_witness_meta' }] } })]) {
    await assert.rejects(sdk.initializeEntityMutationWitnessV1(v), code('INPUT'));
  }
});

test('accessors, proxies, iterators, symbols, prototypes and lossy JSON never execute', async () => {
  let calls = 0;
  const trap = () => { calls++; throw new Error('must never run'); };
  const bad = [];
  const accessor = manifest(); Object.defineProperty(accessor._scope, '_app_id', { get: trap, enumerable: true }); bad.push(accessor);
  const hidden = manifest(); Object.defineProperty(hidden, 'hidden', { value: 1 }); bad.push(hidden);
  const symbol = manifest(); symbol[Symbol('hidden')] = 1; bad.push(symbol);
  const iterator = manifest(); iterator._entities[Symbol.iterator] = trap; bad.push(iterator);
  const sparse = manifest(); sparse._entities = new Array(1); bad.push(sparse);
  const subclass = manifest(); subclass._entities = new (class extends Array {})(...subclass._entities); bad.push(subclass);
  const json = manifest(); json.toJSON = trap; bad.push(json);
  const proto = manifest(); Object.setPrototypeOf(proto, { _contract: 'forged' }); bad.push(proto);
  for (const leaf of [undefined, NaN, Infinity, 1n, trap, new Date(), new Map(), /x/]) {
    const m = manifest(); m._entities[0]._table = leaf; bad.push(m);
  }
  const cyclic = manifest(); cyclic._scope._app_id = cyclic; bad.push(cyclic);
  const polluted = manifest(); Object.defineProperty(polluted._scope, '__proto__', { value: {}, enumerable: true }); bad.push(polluted);
  const proxy = new Proxy(manifest(), { ownKeys: trap, getPrototypeOf: trap, get: trap }); bad.push(proxy);
  const revoked = Proxy.revocable({}, {}); revoked.revoke(); bad.push(revoked.proxy);
  for (const m of bad) await assert.rejects(sdk.initializeEntityMutationWitnessV1(initialize({ _manifest: m })), code('INPUT'));
  const root = initialize(); Object.defineProperty(root, '_target', { get: trap, enumerable: true });
  await assert.rejects(sdk.initializeEntityMutationWitnessV1(root), code('INPUT'));
  assert.equal(calls, 0);
});

test('binder refuses serialized, copied, spread, forged and proxy installations without callbacks', async () => {
  let callbacks = 0; const trap = () => { callbacks++; throw new Error('must never run'); };
  for (const fake of [{}, Object.freeze({}), { _generation: id, _state: 'protected' }, JSON.parse('{"_installation":{}}'),
    { ...sdk.ENTITY_MUTATION_WITNESS_CAPABILITIES_V1 }, new Proxy({}, { get: trap, ownKeys: trap, getPrototypeOf: trap })]) {
    await assert.rejects(sdk.bindEntityMutationWitnessV1(bind({ _installation: fake, _clock: trap, _fault: trap, _owner_context: {} })), code('CAPABILITY'));
  }
  assert.equal(callbacks, 0);
});

test('binding effect grants and profile remain bounded independently of complete coverage', async () => {
  const coverage = manifest(Array.from({ length: 22 }, (_, n) => `table-${n}`));
  for (const profile of ['standard-v1', 'expanded-v1']) {
    const options = bind({ _manifest: coverage, _capacity_profile: profile,
      _effect_entities: coverage._entities.slice(0, 8).map(e => ({ _entity: e._entity, _write: true })) });
    await assert.rejects(sdk.bindEntityMutationWitnessV1(options), code('CAPABILITY'));
    await assert.rejects(sdk.bindEntityMutationWitnessV1({ ...options, _effect_entities: coverage._entities.slice(0, 9).map(e => ({ _entity: e._entity, _write: true })) }), code('CAPACITY'));
  }
  for (const extra of [{ _effect_entities: [{ _entity: 'uncovered', _write: true }] },
    { _effect_entities: [{ _entity: 'effects', _write: true }, { _entity: 'effects', _write: false }] },
    { _hash_policy: 'caller-hash' }, { _clock: 1 }, { _expected_generation: 'invalid' }, { _read_only: true }]) {
    await assert.rejects(sdk.bindEntityMutationWitnessV1(bind(extra)), code('INPUT'));
  }
  const m = manifest(); m._entities[0]._writer_policy = 'read-only';
  await assert.rejects(sdk.bindEntityMutationWitnessV1(bind({ _manifest: m })), code('INPUT'));
  await assert.rejects(sdk.bindEntityMutationWitnessV1(bind({ _capacity_profile: 'larger' })), code('CAPACITY'));
});

test('witness units preserve exact GUID case, full-record expectation and deadline requirements', () => {
  const u = captureMutationUnitV1(unit()); assert.equal(u._unit_id, id); assert.equal(u._records[0]._id, id);
  assert.equal(Object.isFrozen(u._records[0]._create), true);
  for (const v of [unit({ _valid_until: undefined }), unit({ _records: [{ _entity: 'effects', _id: id }] }),
    unit({ _records: [{ _entity: 'effects', _id: id, _expect: null, _update: { label: 'invalid' } }] }),
    unit({ _valid_until: Infinity }), unit({ _revision: '1' }), unit({ _lease: null }), unit({ _lease: false })])
    assert.throws(() => captureMutationUnitV1(v), code('INPUT'));
  const nested = depth => { let v = 'leaf'; for (let i = 0; i < depth; i++) v = { n: v }; return v; };
  const boundary = unit(); boundary._records[0]._create.label = nested(20);
  assert.doesNotThrow(() => captureMutationUnitV1(boundary));
  boundary._records[0]._create.label = nested(21);
  assert.throws(() => captureMutationUnitV1(boundary), code('INPUT'));
});

test('witness unit DTOs reuse exact standard and expanded record/write ceilings', () => {
  const bounded = (records, writes) => unit({ _records: Array.from({ length: records }, (_, n) => {
    const _id = randomUUID(); return { _entity: 'effects', _id, _expect: n < writes ? null : {},
      ...(n < writes ? { _create: { _id } } : {}) };
  }) });
  assert.doesNotThrow(() => captureMutationUnitV1(bounded(8, 4), 'standard-v1'));
  assert.doesNotThrow(() => captureMutationUnitV1(bounded(10, 5), 'expanded-v1'));
  for (const [records, writes, profile] of [[9, 4, 'standard-v1'], [8, 5, 'standard-v1'],
    [11, 5, 'expanded-v1'], [10, 6, 'expanded-v1']])
    assert.throws(() => captureMutationUnitV1(bounded(records, writes), profile), code('INPUT'));
});

test('Decimal64 canonical boundary never rounds through a JavaScript number', () => {
  for (const v of ['0', '1', '9007199254740993', '9223372036854775807']) assert.equal(mutationDecimal64V1(v), v);
  for (const v of [0, 1n, '-1', '00', '01', '1.0', '1e3', ' 1', '+1', '9223372036854775808', '99999999999999999999'])
    assert.throws(() => mutationDecimal64V1(v), code('INPUT'));
});

const operations = {
  begin: () => ({ _binding_key: id, _valid_until: 10000 }),
  'read-next': () => ({ _binding_key: id, _observation_key: id }),
  seal: () => ({ _binding_key: id, _observation_key: id, _capture_sha256: sha }),
  commit: () => ({ _binding_key: id, _guard_key: id, _unit: unit() }),
  cancel: () => ({ _binding_key: id, _observation_key: id }), close: () => ({ _binding_key: id })
};
test('private command denial works through _x.execute and is absent from every module skill catalog', async () => {
  const manager = new XEntityManager(); await sdk._x.loadModuleAsync(manager);
  for (const catalog of [Object.values(XEntityManager._ops), manager.getCommandSkills(),
    ...manager.getOwnSkill()._exports._modules.map(m => m._ops)])
    assert.equal(catalog.some(c => c._name.includes('mutation-witness')), false);
  for (const [op, params] of Object.entries(operations)) {
    for (const _params of [params(), { ...params(), _unknown: true }]) {
      const r = await sdk._x.execute({ _module: 'entity-manager', _op: `mutation-witness-${op}`, _params });
      assert.deepEqual(r, { _ok: false, _error: { _code: prefix + (Object.hasOwn(_params, '_unknown') ? 'INPUT' : 'CAPABILITY'),
        _effect: 'none', _unit_id: null, _record_ids: [] } });
    }
  }
});

test('private handlers reject remote context, forged keys and accessors before reading values', async () => {
  const manager = new XEntityManager(); let calls = 0;
  const trap = () => { calls++; throw new Error('must never run'); };
  for (const [op, params] of Object.entries(operations)) {
    const method = manager[`_mutation_witness_${op.replaceAll('-', '_')}`].bind(manager);
    for (const _ctx of [{ _remote: true }, null, false]) {
      const r = await method({ _params: params(), _ctx }); assert.equal(r._error._code, prefix + 'CAPABILITY');
    }
    for (const c of [Object.defineProperty({}, '_params', { get: trap, enumerable: true }),
      { _params: Object.defineProperty(params(), '_binding_key', { get: trap, enumerable: true }) },
      { _params: { ...params(), _binding_key: {} } }, { _params: new Proxy({}, { ownKeys: trap }) }]) {
      const r = await method(c); assert.equal(r._ok, false); assert.equal(r._error._code, prefix + 'INPUT');
      assert.equal(Object.isFrozen(r._error._record_ids), true);
    }
  }
  assert.equal(calls, 0);
});

test('public consumer declarations enforce opaque installation/observation/guard distinctions', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  execFileSync(process.execPath, [path.join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck',
    '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', '--types', 'node',
    'tests/fixtures/entity-mutation-witness/public-types.ts'], { cwd: root, stdio: 'pipe' });
});
