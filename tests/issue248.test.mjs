import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import { fixture,simpleDefinition } from './postgresql-fixture.mjs';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';
import { migratePostgreSQLStore, provisionPostgreSQLOwnerRole } from '../dist/XEntityManager/PostgreSQLSchema.js';
import { measure, authorize, evidence } from './issue248-meter.mjs';

const def=simpleDefinition('reference'), scope={_app_id:'pg73',_env:'test'}, params={...scope,_entity:def._id};
const principal=Object.freeze({scope}), tls={_mode:'verify',_ca_file:process.env.XPELL_PG_TEST_CA};
async function setup(t,n) {
  const f=await fixture(t,[def],{nativeOwnerRole:true,connection:{_tls:tls}});
  const seed=f.make();await seed.init();
  for(let i=0;i<n;i++) await seed.add({_id:'id'+i,name:'row'+i,score:i%12,active:i%2===0});
  await f.handle.close();
  const maintenance=v=>({...f.maintenance,_connection:{...f.maintenance._connection,_expected_schema_version:v}});
  for(const v of [1,2,3]) await migratePostgreSQLStore({...maintenance(v),_from_version:v,_to_version:v+1,
    ...(v===3?{_owner_role:f.leaseRole,_authorize_recovery_migration:true}:{})});
  await provisionPostgreSQLOwnerRole({...maintenance(4),_owner_role:f.leaseRole,_authorize_owner_role:true});
  const admin=await f.client('owner');
  const table=(await admin.query('SELECT table_name FROM xpell73.ep_entities')).rows[0].table_name;
  await admin.query(`REVOKE INSERT,UPDATE,DELETE ON xpell73."${table}" FROM "${f.role}"`);
  await admin.end();
  return f;
}
async function start(f,config={}) {
  const opts=structuredClone(f.runtimeOptions);
  Object.assign(opts._connections.primary,{_expected_schema_version:4,_timeouts:{_idle_ms:250},...config});
  const handle=f.runtime(opts);
  const m=new XEntityManager({_provider_runtime_context:{...f.context,_postgresql:handle}});
  const registered=await m._register({_params:{...scope,_entity:def}});
  assert.equal(registered._ok,true,JSON.stringify(registered));
  const owner=await m.acquirePostgreSQLStoreOwner({...scope,_connection:'primary',_owner_connection_string_env:f.leaseEnv,
    _entities:[{_entity:def._id,_ordinary_write:false,_unit_write:false}]});
  const provider=m.getStoredEntity(params)._provider;
  async function read(op,extra={},who=principal) {
    authorize();
    if(who!==principal || who.scope!==scope) throw Error('denied');
    // count is an existing provider method, with no public count command.
    if(op==='count') return m.getStoredEntity(params)._provider.count(extra._filter);
    return m['_'+op]({_params:{...extra,...params}});
  }
  const close=async()=>{await m.closePostgreSQLResources();await owner.close()};
  return {m,provider,owner,read,close,admit:fn=>m.admitPostgreSQLFixture(params,fn)};
}
async function exclude(f) {
  await f.admin.query(`ALTER DATABASE "${f.db}" ALLOW_CONNECTIONS false`);
  for(const r of [f.owner,f.role,f.leaseRole]) await f.admin.query(`ALTER ROLE "${r}" NOLOGIN`);
  // Allow the separate strict registration pool to expire. Admission independently checks the census.
  await delay(320);
}
async function reopen(f) {
  const peers=await f.admin.query('SELECT pid FROM pg_stat_activity WHERE datname=$1',[f.db]);
  assert.equal(peers.rowCount,0);
  for(const r of [f.owner,f.role,f.leaseRole]) await f.admin.query(`ALTER ROLE "${r}" LOGIN`);
  await f.admin.query(`ALTER DATABASE "${f.db}" ALLOW_CONNECTIONS true`);
}

test.after(()=>{if(process.env.ISSUE248_EVIDENCE)fs.writeFileSync(process.env.ISSUE248_EVIDENCE,JSON.stringify(evidence,null,2))});
const baseline=process.env.ISSUE248_CONTROL==='1';
for(const n of [0,1,100]) test('matched v4 TLS '+n,async t=>{
  const f=await measure('fixture/'+n,()=>setup(t,n));
  const run=await measure('cold/'+n,()=>start(f));
  const {m,provider:p,read}=run;
  const cases=[['get',{_id:'id0'}],['get',{_id:'missing'}],['count',{}],
    ['find',{_limit:100,_sort:{_sort_by:'score',_sort_order:'desc'}}],
    ['find',{_skip:n,_limit:5}],['find',{_limit:0}],['find',{_filter:{active:true},_skip:1,_limit:7,_reverse_order:true}],
    ['count',{_filter:{active:true}}],['find',{_filter:{score:{_lt:0}},_limit:1}],
    ['find',{_filter:{name:{_in:Array.from({length:12},(_,i)=>'row'+i)}},_skip:12,_limit:2}]];
  const sample=async mode=>{
    const answers=[];
    for(const [i,[op,input]] of cases.entries()){
      const a=await measure([mode,n,op,i].join('/'),()=>read(op,input),true);
      if(op!=='count')assert.equal(a._ok,true,JSON.stringify(a));
      if(op!=='count'){assert.equal(typeof a._ts,'number');assert.equal(typeof a._pt,'number')}
      answers.push(op==='count'?a:{...a,_ts:0,_pt:0});
    }
    assert.equal(answers[0]._result._record?.name,n?'row0':undefined);
    assert.equal(answers[1]._result._record,null);
    assert.equal(answers[2],n);
    for(const i of [3,4,5]) assert.equal(answers[i]._result._records._meta._total_records,n);
    assert.equal(answers[3]._result._records._data.length,n);
    for(const i of [4,5,8,9]) assert.deepEqual(answers[i]._result._records._data,[]);
    assert.equal(answers[9]._result._records._meta._total_records,Math.min(12,n));
    assert.equal(answers[7],Math.ceil(n/2));
    return answers;
  };
  const bad=async()=> {
    const r=await read('find',{_filter:{unknown:true}});
    assert.equal(r._ok,false);
    assert.equal(r._result._code,'E_ENTITY_POSTGRESQL_QUERY_UNSUPPORTED');
    return [r._result._code,r._result.message,r._result._meta];
  };
  const invalid=await measure('invalid-strict/'+n,bad);
  const expected=await sample(baseline?'source':'strict');
  if(baseline){await run.close();return}
  try {
    await measure('admit/'+n,()=>run.admit(()=>exclude(f)));
    assert.deepEqual(await sample('managed'),expected);
    assert.equal((await m._get({_params:{...params,_app_id:'other',_id:'id0'}}))._ok,false);
    assert.deepEqual(await measure('invalid-managed/'+n,bad),invalid);
    await measure('denied/'+n,()=>assert.rejects(read('get',{},{}),/denied/));
    assert.equal((await m._get({_params:{...params,_env:'wrong',_id:'id0'}}))._ok,false);
    await assert.rejects(p.add({name:'unsafe'}));
    const blocked=new Client({connectionString:process.env[f.ownerEnv],ssl:{ca:fs.readFileSync(tls._ca_file)}});
    await measure('excluded/'+n,()=>assert.rejects(blocked.connect(),e=>['28000','55000'].includes(e.code)));
    await blocked.end();
    const restore=new Client({host:process.env.XPELL_PG_TEST_SOCKET,port:+process.env.XPELL_PG_TEST_PORT,
      user:os.userInfo().username,database:f.db,ssl:false});
    await measure('restore-excluded/'+n,()=>assert.rejects(restore.connect(),e=>e.code==='55000'));
    await restore.end();
  } finally {
    await measure('drain/'+n,()=>run.close());
    await measure('maintenance/'+n,()=>reopen(f));
  }
});

// Fault injection is confined to the test process. No provider backdoor or test SQL command.
if(!baseline) {
  for(const fault of ['open','peer','tls','store','plaintext','rights']) test('admission denied '+fault,async t=>{
    const f=await setup(t,1);
    if(fault==='tls'||fault==='store'){
      const config=fault==='tls'?{_tls:{_mode:'verify'}}:{_expected_store_id:'11111111-1111-4111-8111-111111111111'};
      const opts=structuredClone(f.runtimeOptions);
      Object.assign(opts._connections.primary,{_expected_schema_version:4,...config});
      const provider=f.make(def,f.runtime(opts));
      await measure('reject/'+fault,()=>assert.rejects(provider.init(),e=>fault==='store'?
        e._code==='E_ENTITY_POSTGRESQL_STORE_IDENTITY':e._code==='E_ENTITY_POSTGRESQL_UNAVAILABLE'));
      return;
    }
    const run=await start(f,fault==='plaintext'?{_tls:{_mode:'isolated-loopback'}}:{});
    const peer=['rights','peer'].includes(fault)?await f.client('owner'):undefined;
    if(fault==='rights'){
      const table=(await peer.query('SELECT table_name FROM xpell73.ep_entities')).rows[0].table_name;
      await peer.query(`GRANT INSERT ON xpell73."${table}" TO "${f.role}"`);await peer.end();
    }
    try {
      await measure('reject/'+fault,()=>assert.rejects(run.admit(
        fault==='open'?async()=>{}:()=>exclude(f)),e=>e._code==='E_ENTITY_POSTGRESQL_'+(fault==='plaintext'?'CONFIG':'ROLE')));
      await measure('no-fallback/'+fault,()=>assert.rejects(run.provider.get('id0')));
    } finally {
      if(fault==='peer')await peer.end();
      await run.close();await reopen(f);
    }
  });
  for(const fault of ['epoch','incarnation','scope','dirty','transaction','reader-crash','owner-crash','unbind','pause','timeout'])
    test('suppress stale or dirty delivery '+fault,async t=>{
      const f=await setup(t,1);
      const run=await start(f,fault==='timeout'?{_timeouts:{_idle_ms:250,_statement_ms:500}}:{});
      const {m,provider:p,owner,read}=run;
      let reader;
      const original=Client.prototype.query;
      Client.prototype.query=function(q,...args){
        if(typeof q==='string' && q.startsWith('WITH gate'))reader=this;
        return original.call(this,q,...args);
      };
      try {
        await run.admit(()=>exclude(f));
        assert.ok(reader);
        await measure('fault/'+fault,async()=>{
          if(['epoch','incarnation','scope'].includes(fault)) {
            // Mutate only a proof parameter in transit. The actual server must return a false gate on a miss.
            Client.prototype.query=function(q,values,...args){
              if(typeof q==='string'&&q.startsWith('WITH gate')){
                if(fault==='epoch')values[3]='0';
                if(fault==='incarnation')values[1]='11111111-1111-4111-8111-111111111111';
                if(fault==='scope')values[4]='wrong';
              }
              return original.call(this,q,values,...args);
            };
          }
          if(fault==='dirty')await reader.query("SET TimeZone='Asia/Tokyo'");
          if(fault==='transaction')await reader.query('BEGIN');
          if(fault.endsWith('crash')){
            const target=fault==='reader-crash'?'=':'<>';
            const killed=await f.admin.query(`SELECT pg_terminate_backend(pid,2000) AS killed FROM pg_stat_activity
              WHERE datname=$1 AND pid ${target} $2`,[f.db,reader.processID]);
            assert.deepEqual(killed.rows,[{killed:true}]);await delay(30);
          }
          if(['unbind','pause','timeout'].includes(fault)){
            const filter=p.applyHashFilter.bind(p);
            p.applyHashFilter=async(...args)=>{
              if(fault==='unbind')assert.equal((await m._unregister({_params:params}))._ok,true);
              if(fault==='pause')await owner.quiesce();
              if(fault==='timeout')await delay(550);
              return filter(...args);
            };
            assert.equal((await read('find',{}))._ok,false);
          } else {
            const op=fault==='scope'?'find':'get';
            const response=await read(op,{_id:'missing',_skip:100});
            assert.equal(response._ok,false);
            assert.ok(!response._result?._record);
            await assert.rejects(p.count());
          }
        });
        if(fault==='reader-crash') {
          await measure('drain/crash',()=>run.close());
          await measure('reopen/crash',()=>reopen(f));
          const next=await measure('restart/cold',()=>start(f));
          try {
            await measure('restart/admit',()=>next.admit(()=>exclude(f)));
            assert.equal((await measure('managed/restarted',()=>next.read('get',{_id:'id0'}),true))._result._record.name,'row0');
            await assert.rejects(p.get('id0'));
          } finally {await next.close()}
        }
      } finally {
        Client.prototype.query=original;
        await run.close();await reopen(f);
      }
    });
}
