import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';
import { ownerFixture } from './postgresql-owner-fixture.mjs';
import { inspectPostgreSQLSource, retirePostgreSQLSource, verifyPostgreSQLSourceRetirement, assertPostgreSQLSourceRetired } from '../dist/index.js';

const denied=e=>e?._code==='E_ENTITY_POSTGRESQL_SOURCE_RETIREMENT';
test('synchronous native network denial rejects retirement proof without an asynchronous socket cleanup crash',async t=>{
  const f=await prepare(t),result=await actor(t,f.options,'postgresql-retirement-denied-worker.mjs',true);
  assert.equal(result.ok,true);assert.equal(result.code,'E_ENTITY_POSTGRESQL_SOURCE_RETIREMENT');
});
async function prepare(t) {
  const f=await ownerFixture(t), pause=await f.owner.quiesce();
  const source=await inspectPostgreSQLSource({_connection:f.maintenance._connection,_owner:f.owner,_pause:pause});
  const options={_connection:f.maintenance._connection,_runtime_role:f.role,_owner_role:f.leaseRole,_source:source};
  return {...f,pause,source,options,retire:()=>retirePostgreSQLSource({...options,_owner:f.owner,_pause:pause,_authorize_source_retirement:true})};
}
async function actor(t,options,worker='postgresql-retirement-worker.mjs',waitExit=false) {
  const child=fork(fileURLToPath(new URL('./'+worker,import.meta.url)),[],{env:{...process.env,
    XPELL_PG75_RETIREMENT:JSON.stringify(options),XPELL_PG75_ACTOR:JSON.stringify(options)},stdio:['ignore','pipe','pipe','ipc']});
  t.after(()=>{if(child.exitCode===null)child.kill('SIGKILL');});
  return new Promise((resolve,reject)=>{
    let result;
    const timer=setTimeout(()=>reject(Error('retirement actor deadline')),15000);
    child.once('message',r=>{result=r;if(!waitExit){clearTimeout(timer);resolve(r);}});
    child.once('error',e=>{clearTimeout(timer);reject(e);});
    child.once('exit',c=>{clearTimeout(timer);if(c)reject(Error('retirement actor exit'));else if(waitExit)resolve(result);});
  });
}

test('retirement is durable, independently verified after process restart, and no new source owner can start',async t=>{
  const f=await prepare(t);
  await assert.rejects(()=>verifyPostgreSQLSourceRetirement(f.options),denied);
  const proof=await f.retire();
  assert.throws(()=>f.owner.assertOwned());
  await assertPostgreSQLSourceRetired(proof,f.source);
  const c=await f.client('owner');
  const fence=(await c.query('SELECT epoch::text AS epoch,owner_id FROM xpell73.ep_fence')).rows[0];
  assert.equal(fence.epoch,'2'); assert.notEqual(fence.owner_id,f.source._owner_id);
  const restarted=await actor(t,f.options);assert.equal(restarted.ok,true);assert.equal(restarted.serializedProof,'{}');
  const sourceRestart=await actor(t,{config:f.config,options:f.options?{...f.scope,_connection:'primary',_owner_connection_string_env:f.leaseEnv,
    _entities:f.definitions.map(d=>({_entity:d._id,_unit_write:true,_ordinary_write:false}))}:null,definitions:f.definitions},'postgresql-owner-worker.mjs');
  assert.equal(sourceRestart.ok,false);
  const owner=new Client({connectionString:process.env[f.leaseEnv],ssl:false});owner.on('error',()=>{});await owner.connect();
  try{await assert.rejects(()=>owner.query('UPDATE xpell73.ep_fence SET epoch=epoch+1'),e=>e.code==='42501');}finally{await owner.end();}
  await assert.rejects(()=>assertPostgreSQLSourceRetired({},f.source),denied);
  await assert.rejects(()=>assertPostgreSQLSourceRetired(structuredClone(proof),f.source),denied);
  await assert.rejects(()=>assertPostgreSQLSourceRetired(proof,{...f.source,_store_id:randomUUID()}),denied);
});

test('retirement requires genuine pause, explicit maintenance authority and exact original provenance',async t=>{
  const f=await prepare(t),before=(await (await f.client('owner')).query('SELECT epoch::text AS epoch FROM xpell73.ep_fence')).rows[0];
  for(const changes of [{_authorize_source_retirement:false},{_pause:{}},{_source:{...f.source,_database_oid:'1'}},
    {_source:{...f.source,_epoch:'2'}},{_connection:{...f.maintenance._connection,_connection_string_env:f.runtimeEnv}}])
    await assert.rejects(()=>retirePostgreSQLSource({...f.options,_owner:f.owner,_pause:f.pause,_authorize_source_retirement:true,...changes}));
  assert.equal((await (await f.client('owner')).query('SELECT epoch::text AS epoch FROM xpell73.ep_fence')).rows[0].epoch,before.epoch);
  await f.owner.probe();
});

test('extra writers or inherited role permissions fail closed without revoking qualified roles',async t=>{
  const f=await prepare(t),c=await f.client('owner'),table=f.inventory._layouts[0]._table;
  await c.query(`GRANT UPDATE ON xpell73."${table}" TO PUBLIC`);
  await assert.rejects(()=>f.retire(),denied);
  await c.query(`REVOKE UPDATE ON xpell73."${table}" FROM PUBLIC`);
  await f.admin.query(`GRANT "${f.role}" TO "${f.leaseRole}"`);
  await assert.rejects(()=>f.retire(),denied);
  await f.admin.query(`REVOKE "${f.role}" FROM "${f.leaseRole}"`);
  assert.equal((await c.query('SELECT epoch::text AS epoch FROM xpell73.ep_fence')).rows[0].epoch,'1');
  await f.owner.probe();
});

test('retirement waits for the actual PostgreSQL shared/exclusive handover barrier',async t=>{
  const f=await prepare(t),prior=await f.client();
  await prior.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
  await prior.query('SELECT singleton FROM xpell73.ep_fence WHERE singleton FOR SHARE');
  let finished=false;const retire=f.retire().then(p=>{finished=true;return p;});
  let blocked=false;
  for(let n=0;n<50;n++) {
    const locks=await f.admin.query("SELECT pid FROM pg_stat_activity WHERE datname=$1 AND usename=$2 AND wait_event_type='Lock'",[f.db,decodeURIComponent(new URL(process.env[f.ownerEnv]).username)]);
    if(locks.rowCount){blocked=true;break;}
    await new Promise(r=>setTimeout(r,20));
  }
  assert.equal(blocked,true);assert.equal(finished,false);
  await prior.query('COMMIT');const proof=await retire;await assertPostgreSQLSourceRetired(proof,f.source);
});

test('lost retirement COMMIT response is uncertain; committed readback can reconcile without replay',async t=>{
  const f=await prepare(t),original=Client.prototype.query;let lost=false;
  Client.prototype.query=async function(...args){
    const r=await original.apply(this,args);
    if(!lost&&args[0]==='COMMIT'){lost=true;throw Error('synthetic lost retirement acknowledgement');}
    return r;
  };
  try{await assert.rejects(()=>f.retire(),e=>e?._code==='E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN');}
  finally{Client.prototype.query=original;}
  assert.equal(lost,true);assert.throws(()=>f.owner.assertOwned());
  const proof=await verifyPostgreSQLSourceRetirement(f.options);await assertPostgreSQLSourceRetired(proof,f.source);
  assert.equal((await actor(t,f.options)).ok,true);
});

test('shutdown, wrong original identity, unreachability and regranted privileges never fabricate retirement proof',async t=>{
  const f=await prepare(t);
  await f.retire();
  const proof=await verifyPostgreSQLSourceRetirement(f.options);
  await assert.rejects(()=>verifyPostgreSQLSourceRetirement({...f.options,_source:{...f.source,_schema_oid:'1'}}),denied);
  const uri=new URL(process.env[f.ownerEnv]);uri.port='58779';const env='XPELL_PG75_UNREACHABLE_RETIREMENT';process.env[env]=uri.toString();
  try{await assert.rejects(()=>verifyPostgreSQLSourceRetirement({...f.options,_connection:{...f.maintenance._connection,_connection_string_env:env}}),denied);}
  finally{delete process.env[env];}
  const c=await f.client('owner');
  // Synthetic hostile maintenance change only; no re-admission API is provided.
  await c.query(`GRANT UPDATE(epoch) ON xpell73.ep_fence TO "${f.leaseRole}"`);
  await assert.rejects(()=>assertPostgreSQLSourceRetired(proof,f.source),denied);
});

test('closing an original owner without durable retirement never authorizes a restored copy',async t=>{
  const f=await prepare(t);await f.owner.close();
  await assert.rejects(()=>verifyPostgreSQLSourceRetirement(f.options),denied);
  assert.equal((await actor(t,f.options)).ok,false);
});
