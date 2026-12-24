import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import fs from 'node:fs';
import { observeFixture, authorize, measure, evidence } from './issue248-meter.mjs';
import { ownerFixture } from './postgresql-owner-fixture.mjs';
import { bindManagedReads, assertManagedReads } from '../dist/index.js';

const tls={_mode:'verify',_ca_file:process.env.XPELL_PG_TEST_CA};
const connection={_tls:tls,_pool:{_max:3},_timeouts:{_idle_ms:300000}};
const names=['keys','effects','receipts','reference'];
const expiry=()=>({_until:Date.now()+5000});
const pair=[
 {_entity:'keys',_name:'subject',_where:{_id:[':actor']},_max:1,_one:true},
 {_entity:'effects',_name:'data',_where:{key:['subject.key']},_max:8},
 {_entity:'receipts',_name:'proofs',_where:{key:['data.key']},_max:8}
];
async function controller(f,seal){
 const roles=[new URL(process.env[f.ownerEnv]).username,f.role,f.leaseRole];
 if(seal)await f.admin.query(`ALTER DATABASE "${f.db}" ALLOW_CONNECTIONS false`);
 else assert.equal((await f.admin.query('SELECT pid FROM pg_stat_activity WHERE datname=$1',[f.db])).rowCount,0);
 for(const name of roles)await f.admin.query(`ALTER ROLE "${name}" ${seal?'NOLOGIN':'LOGIN'}`);
 if(!seal)await f.admin.query(`ALTER DATABASE "${f.db}" ALLOW_CONNECTIONS true`);
}
const setup=t=>ownerFixture(t,{version:4,connection});
const options=(f,n=4)=>({...f.scope,_owner_context:f.owner._context,_entities:names,_readers:n,_exclude:()=>controller(f,true)});
const add=(f,id)=>f.command('add',{_entity:'keys',_data:{_id:id,key:id,amount:1}});
const clean=async(f,h)=>{await h?.close();await f.owner.close();await controller(f,false)};
const record=(entity,id)=>({_entity:entity,_id:id,_expect:null,_create:{_id:id,key:id,amount:1}});
test.after(()=>{if(process.env.METRICS)fs.writeFileSync(process.env.METRICS,JSON.stringify(evidence))});
test('multi-entity serializable snapshots with strict ordinary and fenced unit writers',async t=>{
 const f=await measure('startup',()=>setup(t)),unit=await f.bind(),actor=randomUUID();
 await observeFixture(f);
 assert.equal((await add(f,actor))._ok,true);
 const admit=options(f,16);
 await assert.rejects(bindManagedReads({...admit,_env:'other'}));
 await assert.rejects(bindManagedReads({...admit,_owner_context:{}}));
 const h=await measure('admission',()=>bindManagedReads(admit));
 try{
  assertManagedReads(h);assert.throws(()=>assertManagedReads({...h}));
  const paired=h.bind(pair,1,8192);
  assert.throws(()=>h.bind([...pair,{...pair[0]}],1,8192));
  assert.throws(()=>h.bind([{...pair[0],_where:{key:['data.key']}},...pair.slice(1)],1,8192));
  const strict=await f.command('find',{_entity:'keys',_limit:8,_filter:{amount:1}});
  const page=await measure('paired',()=>paired({actor},expiry()));
  assert.deepEqual(page.rows('data'),[]);
  assert.throws(()=>page.guard('bad',[{_entity:'keys',_id:actor,_expect:{}}],8));
  await assert.rejects(paired({actor:'other'},expiry()),e=>e._code.endsWith('DENIED'));
  await assert.rejects(h.bind(pair,1,100)({actor},expiry()),e=>e._code.endsWith('OVERFLOW'));
  const guard=page.guard('ok',[{_entity:'keys',_id:actor,_expect:page.rows('subject')[0]}],8);
  assert.equal(guard._type,'locked-read/1');
  assert.equal((await h.read('keys','get',{_id:'absent'})),null);
  assert.deepEqual(await h.read('keys','page',{amount:1},{_limit:8}),strict._result._records);
  assert.equal((await h.read('keys','page',{}, {_limit:0}))._meta._total_records,1);
  assert.equal((await h.read('keys','page',{}, {_skip:1,_limit:1}))._data.length,0);
  assert.equal(await h.read('keys','count',{amount:null}),0);
  const reversed=await h.read('keys','page',{}, {_limit:8,_sort:{_sort_by:'amount',_sort_order:'desc'}});
  assert.equal(reversed._data[0]._id,actor);
  const ctrl=new AbortController();ctrl.abort();
  await assert.rejects(h.read('keys','count',{},{},{...expiry(),_signal:ctrl.signal}));
  const seen=new Set(), original=Client.prototype.query;
  Client.prototype.query=function(q,...rest){
    if(typeof q==='string'&&q.startsWith('WITH gate'))seen.add(this.processID);
    return original.call(this,q,...rest);
  };
  try{
   for(const n of [1,4,16]){
    for(const kind of ['get','count','page']){
     for(let pass=0;pass<5;pass++){
      const before=evidence.length;
      const answers=await measure('warm/'+n+'/'+kind,()=>Promise.all(Array.from({length:n},async()=>{
       authorize();return h.read('keys',kind,kind==='get'?{_id:actor}:{},{_limit:100});
      })));
      const row=evidence[before];
      assert.deepEqual([row.auth,row.sql,row.completed,row.checkouts,row.connects],[n,n,n,n,0]);
      assert.equal(answers.length,n);
     }
    }
    const [write,ordinary,reads]=await measure('mixed/'+n,()=>Promise.all([
      unit.commit({_unit_id:randomUUID(),_records:[record('effects',n===1?actor:randomUUID()),record('receipts',n===1?actor:randomUUID())]}),
      add(f,randomUUID()),Promise.all(Array.from({length:n},()=>paired({actor},expiry()))) ]));
    assert.equal(write._ok,true,write._result?._code);assert.equal(ordinary._ok,true);
    assert.equal(write._result._durability_attestation._commit,'confirmed');
    for(const r of reads)assert.equal(r.rows('data').length,r.rows('proofs').length);
   }
   assert.equal(seen.size,16);
  } finally {Client.prototype.query=original}
  assert.equal((await paired({actor},expiry())).rows('proofs').length,1);
  assert.equal(await h.read('keys','count',{amount:1}),4);
  const old=await paired({actor},expiry());
  const pause=await f.owner.quiesce();
  await assert.rejects(h.read('keys','count',{}));f.owner.resume(pause);
  assert.throws(()=>old.attest());
  await h.close();assert.throws(()=>old.attest());
 } finally {await measure('drain',()=>clean(f,h))}
});
for(const fault of ['unexpected','role','open','terminate','dirty','stale','owner','cancel'])test('controlled transition '+fault,async t=>{
 const f=await setup(t), opts=options(f), peer=fault==='unexpected'?await f.client('owner'):null;
 let h;
 try{
  if(peer||fault==='open'){
    await assert.rejects(bindManagedReads({...opts,...(peer?{}:{_exclude:async()=>{}})}));return;
  }
  h=await bindManagedReads(opts);
  if(fault==='role')await f.admin.query(`ALTER ROLE "${f.role}" LOGIN`);
  if(fault==='terminate'||fault==='owner'){
    const q=await f.admin.query("SELECT pg_terminate_backend(pid,2000) FROM pg_stat_activity WHERE datname=$1 AND usename=$2 LIMIT 1",[f.db,fault==='owner'?f.leaseRole:f.role]);
    assert.equal(q.rowCount,1);
  }
  if(fault==='stale')await f.command('unregister',{_entity:'reference'});
  const original=Client.prototype.query, ac=new AbortController();
  if(['dirty','cancel'].includes(fault))Client.prototype.query=async function(q,...rest){
    if(typeof q==='string'&&q.startsWith('WITH gate')){
      if(fault==='dirty')await original.call(this,"SET TimeZone='Asia/Tokyo'");
      else ac.abort();
    }
    return original.call(this,q,...rest);
  };
  try{await assert.rejects(h.read('keys','get',{_id:'missing'},{},{...expiry(),_signal:ac.signal}))}
  finally{Client.prototype.query=original}
  if(fault!=='cancel')await assert.rejects(h.read('keys','count',{}));
 } finally {await peer?.end();await clean(f,h)}
});
test('revoke, drain, rotate fixture certificate, strict rollback, fresh epoch, reject changed DDL',async t=>{
 const {execFileSync}=await import('node:child_process');
 const {setTimeout:wait}=await import('node:timers/promises');
 const socket=process.env.XPELL_PG_TEST_SOCKET;
 assert.match(socket,/^\/private\/tmp\/issue-76-poc248\.[a-zA-Z0-9]{8}$/);
 assert.equal(tls._ca_file,socket+'/server.pem');
 const f=await setup(t),id=randomUUID();
 assert.equal((await add(f,id))._ok,true);
 const h=await bindManagedReads(options(f));
 await clean(f,h);
 const old=socket+'/retired.pem';fs.copyFileSync(tls._ca_file,old);
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-noenc','-keyout',socket+'/server.key',
  '-out',tls._ca_file,'-days','2','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost'],{stdio:'ignore'});
 await f.admin.query('SELECT pg_reload_conf()');await wait(300);
 const previous=structuredClone(f.config);previous._connections.primary._tls._ca_file=old;
 await assert.rejects(f.make(f.definitions[2],f.runtime(previous)).init());
 for(const name of names)await f.command('unregister',{_entity:name});
 const rt=f.runtime(f.config);f.manager._provider_runtime_context={...f.context,_postgresql:rt};
 for(const d of f.definitions)assert.equal((await f.command('register',{_entity:d}))._ok,true);
 const owner=await f.manager.acquirePostgreSQLStoreOwner(f.options);
 assert.equal((await f.command('get',{_entity:'keys',_id:id}))._result._record.key,id);
 const next=await bindManagedReads({...options(f),_owner_context:owner._context});
 assert.notEqual(next.descriptor._epoch,h.descriptor._epoch);
 assert.equal((await next.read('keys','get',{_id:id})).key,id);
 await assert.rejects(async()=>h.read('keys','get',{_id:id}),e=>e._code.endsWith('UNAVAILABLE'));
 await clean({...f,owner},next);
 const admin=await f.client('owner');
 const name=f.inventory._layouts.find(l=>l._definition._id==='keys')._table;
 await admin.query(`ALTER TABLE xpell73."${name}" ADD COLUMN unexpected text`);await admin.end();
 await assert.rejects(f.make(f.definitions[2],f.runtime(f.config)).init(),e=>e._code.endsWith('SCHEMA_MISMATCH'));
});
