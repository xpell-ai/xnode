import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fixture,simpleDefinition,scopeIdentity,isPGError} from './postgresql-fixture.mjs';
import {layoutFor} from '../dist/XEntityManager/PostgreSQLValues.js';
import {recordDDL,MIGRATION_CHECKSUMS} from '../dist/XEntityManager/PostgreSQLSchema.js';
import {createEntityProvider} from '../dist/XEntityManager/EntityProviderRegistry.js';
import {resolve_entity_scope_identity} from '../dist/XEntityManager/EntityScope.js';
import {unitFixture,unit} from './postgresql-local-unit-fixture.mjs';

const definition=(id='records',field={})=>simpleDefinition(id,{status:{_type:'String',_required:true,_index:{_enum:['active','disabled']},...field}});
test('E2 legacy nested enum is index metadata only on actual PostgreSQL and SQLite CRUD',async t=>{
  const d=definition(),f=await fixture(t,[d]),pg=f.make();await pg.init();
  const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'issue75-enum-parity-'));
  const sqlite=createEntityProvider({...d,_storage:{_provider:'sqlite',_scope:'app'}},resolve_entity_scope_identity({_provider:'sqlite',_app_id:'pg73',_env:'test',_entity_id:d._id}),{_work_folder:root,_sqlite_require_full_durability:true});
  t.after(async()=>{await sqlite.dispose();fs.rmSync(root,{recursive:true,force:true});});await sqlite.init();
  for(const p of [pg,sqlite]) {
    const value=await p.add({name:'first',status:'outside-declared-domain'});
    assert.equal(value.status,'outside-declared-domain');
    await p.update({_id:value._id},{status:'another-outside-domain'});
    assert.equal((await p.get(value._id)).status,'another-outside-domain');
    assert.equal(await p.count({status:'another-outside-domain'}),1);
    assert.equal(await p.count({status:'active'}),0);
  }
});

test('E2 never merges nested metadata into an authoritative field enum',async t=>{
  const d=definition('field_enum',{_enum:['active']}),f=await fixture(t,[d]),p=f.make();await p.init();
  await assert.rejects(()=>p.add({name:'bad',status:'disabled'}),isPGError('VALUE'));
  const good=await p.add({name:'good',status:'active'});
  await assert.rejects(()=>p.update({_id:good._id},{status:'disabled'}),isPGError('VALUE'));
  assert.equal((await p.get(good._id)).status,'active');
});

test('E2 preserves physical DDL, existing option validation and unique constraints',async t=>{
  const d=definition(),identity=scopeIdentity(d)._physical_identity;
  const old=structuredClone(d);old._schema.status._index=true;
  assert.deepEqual(recordDDL('xpell73',layoutFor(d,identity)),recordDDL('xpell73',layoutFor(old,identity)));
  for(const index of [{_enum:['active'],_unique:'true'},{_enum:['active'],_primary:1},{_enum:['active'],_unknown:true}]) {
    const bad=definition('bad',{_index:index});assert.throws(()=>layoutFor(bad,scopeIdentity(bad)._physical_identity),isPGError('SCHEMA_UNSUPPORTED'));
  }
  const unique=definition('unique',{_index:{_enum:['active'],_unique:true}}),f=await fixture(t,[unique]),p=f.make();await p.init();
  await p.add({name:'one',status:'outside'});await assert.rejects(()=>p.add({name:'two',status:'outside'}));
  assert.equal(await p.count({status:'outside'}),1);
  assert.equal(MIGRATION_CHECKSUMS.length,6);
  // The tracked-store migration extends the ledger without changing v1-v3.
  assert.deepEqual(MIGRATION_CHECKSUMS.slice(0,4),["", "5ecaeceef0b23bac3590f12e1a45461f54f642f0411ded1ec21338db74c0c4c8", "ec3268246efaaaad97b068a806552335bc24e23a21c0c42bb7a2cb9645e6b715", "850a3a958c77eceaf0511d93fb4530faf08fe6c1d4f235c1f1d033db50cc6a7d"]);
});

test('E2 metadata does not weaken atomic guards or ordinary field enum rollback',async t=>{
  const {unitDefinition}=await import('./postgresql-local-unit-fixture.mjs');
  const d=unitDefinition('effects');d._schema.status={_type:'String',_required:true,_index:{_enum:['active']}};
  const r=unitDefinition('receipts',true),f=await unitFixture(t,{definitions:[d,r]});
  const id=randomUUID(),receipt=randomUUID();
  const result=await f.bound.commit(unit({_entity:'effects',_id:id,_expect:null,_create:{_id:id,key:id,amount:1,status:'outside'}},
    {_entity:'receipts',_id:receipt,_expect:null,_create:{_id:receipt,key:receipt,amount:1}}));
  assert.equal(result._ok,true);assert.equal((await f.read('effects',id)).status,'outside');
  const duplicate=randomUUID();
  const rejected=await f.bound.commit(unit({_entity:'effects',_id:id,_expect:{...(await f.read('effects',id)),status:'wrong'},_update:{status:'still-outside'}},
    {_entity:'receipts',_id:duplicate,_expect:null,_create:{_id:duplicate,key:duplicate,amount:1}}));
  assert.equal(rejected._ok,false);assert.equal(await f.read('receipts',duplicate),null);
});
