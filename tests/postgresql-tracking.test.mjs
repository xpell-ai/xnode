import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ownerFixture} from './postgresql-owner-fixture.mjs';
import {inspectTrackedStore,certifyTrackedStore} from '../dist/index.js';

const tracking={_policy_sha256:'a'.repeat(64),_routes:['effects','receipts','keys','reference'].map(_entity=>({
  _entity,_domains:[{_space:'individual',_field:'_id'},{_space:'group'}],_watch:_entity==='effects'
}))};
const unit=(..._records)=>({_unit_id:randomUUID(),_records});
const create=(_entity,_id=randomUUID())=>({_entity,_id,_expect:null,_create:{_id,key:_id,amount:1}});

test('v5 enrollment requires complete routes',async t=>{
  await assert.rejects(()=>ownerFixture(t,{version:5,tracking:{...tracking,_routes:tracking._routes.slice(1)}}),
    e=>e._code==='E_ENTITY_POSTGRESQL_PLACEMENT');
});

test('unit guards, rollback, owner pause and ordinary bulk effects',async t=>{
  const f=await ownerFixture(t,{version:5,tracking});
  const paused=async fn=>{
    const token=await f.owner.quiesce();
    try {return await fn({_owner:f.owner,_pause:token,_tracking:tracking,_binding_sha256:'0'.repeat(64),_connection:f.config._connections.primary});}
    finally {f.owner.resume(token);}
  };
  const read=()=>paused(inspectTrackedStore);
  const empty=await read();
  assert.equal(empty._generation,null);
  assert.deepEqual(empty._marks,[]);
  const bound=await f.bind(), effect=create('effects'),receipt=create('receipts');
  assert.ok((await bound.commit(unit({_entity:'effects',_id:effect._id,_expect:null})))._ok);
  assert.deepEqual(await read(),empty);
  const fault=await f.bind({_fault:point=>{if(point==='after_write_1')throw Error('injected');}});
  assert.equal((await fault.commit(unit(effect,receipt)))._ok,false);
  assert.deepEqual(await read(),empty);
  assert.ok((await bound.commit(unit(effect,receipt)))._ok);
  const changed=await read();
  assert.deepEqual(changed._marks.filter(m=>m.lane===2).map(m=>m.key),[effect._id]);
  assert.deepEqual(changed._marks.filter(m=>m.lane===1).map(m=>m.key).sort(),['*',effect._id,receipt._id].sort());
  assert.equal((await bound.commit(unit(effect)))._ok,false);
  assert.deepEqual(await read(),changed);
  const expired=await paused(async input=>{
    await assert.rejects(inspectTrackedStore({...input,_tracking:{...tracking,_policy_sha256:'b'.repeat(64)}}));
    return {...input,...f.maintenance,_verified_quiet:true,_domains:[]};
  });
  await assert.rejects(certifyTrackedStore(expired));
  assert.deepEqual(await read(),changed);
  await paused(input=>certifyTrackedStore({...expired,_pause:input._pause}));
  const proof=await read();
  assert.ok(proof._generation);assert.deepEqual(proof._marks,[]);
  await paused(async input=>assert.rejects(inspectTrackedStore({...input,_binding_sha256:'1'.repeat(64)})));
  const ids=[randomUUID(),randomUUID()];
  for(const id of ids)assert.ok((await f.command('add',{_entity:'keys',_data:{_id:id,key:id,amount:1}}))._ok);
  const a=await read();
  assert.deepEqual(a._marks.map(m=>m.key).sort(),['*',...ids].sort());
  assert.ok((await f.command('update',{_entity:'keys',_filter:{amount:1},_updates:{amount:2}}))._ok);
  const b=await read();
  assert.ok((await f.command('delete',{_entity:'keys',_filter:{amount:2}}))._ok);
  const c=await read();
  for(const [i,m] of a._marks.entries()){
    assert.equal(m.key,c._marks[i].key);
    assert.notEqual(m.stamp,b._marks[i].stamp);
    assert.notEqual(b._marks[i].stamp,c._marks[i].stamp);
  }
  assert.ok((await f.command('delete',{_entity:'keys',_filter:{amount:2}}))._ok);
  assert.deepEqual(await read(),c);
});

test('v5 writer cannot clear marks, and a failed mark write rolls back the business write',async t=>{
  const f=await ownerFixture(t,{version:5,tracking});
  const runtime=await f.client(),admin=await f.client('owner');
  for(const sql of ['DELETE FROM xpell73.ep_change','UPDATE xpell73.ep_change SET key=key',
    'UPDATE xpell73.ep_store SET coverage=NULL']){
    await assert.rejects(runtime.query(sql),e=>e.code==='42501');
  }
  const effect=create('effects'),bound=await f.bind();
  await admin.query('REVOKE UPDATE(stamp) ON xpell73.ep_change FROM "' + f.role + '"');
  assert.equal((await bound.commit(unit(effect)))._ok,false);
  await admin.query('GRANT UPDATE(stamp) ON xpell73.ep_change TO "' + f.role + '"');
  assert.equal((await runtime.query('SELECT count(*) FROM xpell73.ep_change')).rows[0].count,'0');
  assert.ok((await bound.commit(unit(effect)))._ok);
  const pause=await f.owner.quiesce();
  const inspect=()=>inspectTrackedStore({_owner:f.owner,_pause:pause,_tracking:tracking,
    _binding_sha256:'0'.repeat(64),_connection:f.config._connections.primary});
  const original=await inspect();
  await admin.query('GRANT DELETE ON xpell73.ep_change TO PUBLIC');
  await assert.rejects(inspect,e=>e._code==='E_ENTITY_POSTGRESQL_SCHEMA_MISMATCH');
  await admin.query('REVOKE DELETE ON xpell73.ep_change FROM PUBLIC');
  assert.deepEqual(await inspect(),original);
  f.owner.resume(pause);
});

test('v5 moves track both tenants and a missing selector aborts the complete unit',async t=>{
  const {unitDefinition}=await import('./postgresql-local-unit-fixture.mjs');
  const definitions=['effects','receipts','keys','reference'].map(name=>unitDefinition(name,name==='receipts',
    {_tenant:{_type:'String'}}));
  const routes=tracking._routes.map(r=>({...r,_domains:[{_space:'tenant',_field:'_tenant'}]}));
  const plan={...tracking,_routes:routes};
  const f=await ownerFixture(t,{version:5,tracking:plan,definitions});
  const bound=await f.bind(),effect=create('effects'),receipt=create('receipts');
  effect._create._tenant='first';
  assert.equal((await bound.commit(unit(effect,receipt)))._ok,false);
  const created=await bound.commit(unit(effect));
  assert.ok(created._ok);
  const before=created._result._records[0]._record;
  const read=async()=>{
    const pause=await f.owner.quiesce();
    try{return await inspectTrackedStore({_owner:f.owner,_pause:pause,_tracking:plan,
      _binding_sha256:'0'.repeat(64),_connection:f.config._connections.primary});}
    finally{f.owner.resume(pause);}
  };
  const first=await read();
  assert.ok((await bound.commit(unit({_entity:'effects',_id:effect._id,_expect:before,_update:{_tenant:'second'}})))._ok);
  const second=await read();
  const dirty=cut=>cut._marks.filter(m=>m.lane===1);
  assert.deepEqual(dirty(second).map(m=>m.key),['first','second']);
  assert.notEqual(dirty(first)[0].stamp,dirty(second)[0].stamp);
});
