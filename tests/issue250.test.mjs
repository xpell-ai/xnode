import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import fs from 'node:fs';
import { observeFixture, authorize, measure, evidence } from './issue248-meter.mjs';
import { ownerFixture } from './postgresql-owner-fixture.mjs';
import { bindManagedReads, assertManagedReads } from '../dist/index.js';

const tls={_mode:'verify',_ca_file:process.env.XPELL_PG_TEST_CA};
const connection={_tls:tls,_pool:{_max:1},_timeouts:{_idle_ms:1800}};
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
import {setTimeout as wait} from 'node:timers/promises'
import {execFileSync} from 'node:child_process'
const modern=f=>({...f.scope,_owner_context:f.owner._context,_entities:names,_readers:2,_lifecycle:'fenced-pool/1'})
async function reopen(f){
 for(const name of names)await f.command('unregister',{_entity:name})
 const rt=f.runtime(f.config);f.manager._provider_runtime_context={...f.context,_postgresql:rt}
 for(const d of f.definitions)assert.ok((await f.command('register',{_entity:d}))._ok)
 const owner=await f.manager.acquirePostgreSQLStoreOwner(f.options)
 return {...f,owner}
}
test('legacy fixture migration, rolling TLS replacement and new writer epoch',async t=>{
 const f=await setup(t),id=randomUUID()
 assert.ok((await add(f,id))._ok)
 const old=await bindManagedReads(options(f,2))
 await clean(f,old)
 const a=await reopen(f)
 const h=await bindManagedReads(modern(a))
 assert.equal((await h.read('keys','get',{_id:id})).key,id)
 await h.close();await a.owner.close()
 const socket=process.env.XPELL_PG_TEST_SOCKET
 assert.equal(tls._ca_file,socket+'/server.pem')
 const retired=socket+'/retired.pem';fs.copyFileSync(tls._ca_file,retired)
 execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-noenc','-keyout',socket+'/server.key','-out',tls._ca_file,'-days','2','-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:localhost'],{stdio:'ignore'})
 await f.admin.query('SELECT pg_reload_conf()');await wait(400)
 const previous=structuredClone(f.config);previous._connections.primary._tls._ca_file=retired
 await assert.rejects(f.make(f.definitions[2],f.runtime(previous)).init())
 const b=await reopen(f), next=await bindManagedReads(modern(b))
 assert.notEqual(next.descriptor._epoch,h.descriptor._epoch)
 assert.equal((await next.read('keys','get',{_id:id})).key,id)
 await assert.rejects(async()=>h.read('keys','get',{_id:id}))
 await next.close();await b.owner.close()
})
test('one SQL and one checkout, operator slot, expiry, idle acquisition, lease replacement, drain',async t=>{
 const f=await setup(t),actor=randomUUID()
 await observeFixture(f)
 assert.ok((await add(f,actor))._ok)
 const h=await bindManagedReads(modern(f))
 const operator=await f.client('owner')
 const status=await f.admin.query("SELECT count(*) AS total FROM pg_stat_activity WHERE backend_type='client backend'")
 assert.equal(+status.rows[0].total,4)
 await operator.end()
 const read=()=>h.read('keys','get',{_id:actor})
 for(const k of ['get','count','page'])await measure('managed-'+k,()=>{authorize();return h.read('keys',k,k==='get'?{_id:actor}:{},{_limit:10})},true)
 const pairRead=h.bind(pair,1,8192)
 await assert.rejects(pairRead({actor},{_until:Date.now()-1}),e=>e._code.endsWith('TIMEOUT'))
 const ac=new AbortController();ac.abort()
 await assert.rejects(pairRead({actor},{...expiry(),_signal:ac.signal}))
 await wait(2200)
 const first=await measure('idle-replacement',read)
 assert.equal(first.key,actor)
 assert.equal(evidence.at(-1).connects,1)
 assert.equal(evidence.at(-1).sql,5)
 const second=await measure('managed-warm-replacement',()=>{authorize();return read()},true)
 assert.deepEqual(first,second)
 const peer=await f.client()
 await assert.rejects(peer.query('CREATE TABLE xpell73.unauthorized (x integer)'),e=>e.code==='42501')
 await assert.rejects(peer.query('UPDATE xpell73.ep_fence SET epoch=epoch'),e=>e.code==='42501')
 await peer.end();await wait(80)
 const receipt=await pairRead({actor},expiry())
 const pause=await f.owner.quiesce()
 assert.throws(()=>receipt.attest())
 f.owner.resume(pause)
 await assert.rejects(read())
 await h.close();await f.owner.close()
})
for(const fault of ['schema','grant','extraneous-runtime','owner'])test('deny live '+fault+' drift',async t=>{
 const f=await setup(t),actor=randomUUID()
 assert.ok((await add(f,actor))._ok)
 const h=await bindManagedReads(modern(f))
 const other=await f.client(fault==='extraneous-runtime'?'runtime':'owner')
 const table=f.inventory._layouts.find(l=>l._definition._id==='keys')._table
 if(fault==='schema')await other.query('ALTER TABLE xpell73."'+table+'" ADD COLUMN unexpected text')
 if(fault==='grant')await other.query('GRANT CREATE ON SCHEMA xpell73 TO "'+f.role+'"')
 if(fault==='owner')await f.admin.query('SELECT pg_terminate_backend(pid,2000) FROM pg_stat_activity WHERE datname=$1 AND usename=$2',[f.db,f.leaseRole])
 await assert.rejects(async()=>h.read('keys','get',{_id:actor}))
 assert.throws(()=>h.check())
 await other.end();await h.close();await f.owner.close()
})
