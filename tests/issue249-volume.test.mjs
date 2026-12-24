import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as native from '../dist/index.js';
import { observeFixture, authorize, measure, evidence } from './issue248-meter.mjs';
import { ownerFixture } from './postgresql-owner-fixture.mjs';

test('same v4 fixture and native provider envelope at 0, 1, 100 and 512',async t=>{
  const connection={_tls:{_mode:'verify',_ca_file:process.env.XPELL_PG_TEST_CA},_pool:{_max:3},_timeouts:{_idle_ms:300000}};
  const f=await measure('startup',()=>ownerFixture(t,{version:4,connection}));
  await observeFixture(f);
  const provider=f.manager.getStoredEntity({...f.scope,_entity:'keys'})._provider;
  const principal=Object.freeze({...f.scope,entity:'keys'}), key=randomUUID();
  const managed=process.env.PROFILE==='managed';
  let h;
  try {
    if(managed)h=await measure('admission',()=>native.bindManagedReads({...f.scope,
      _owner_context:f.owner._context,_entities:['keys','effects','receipts','reference'],_readers:16,
      _exclude:async()=>{
        await f.admin.query(`ALTER DATABASE "${f.db}" ALLOW_CONNECTIONS false`);
        for(const role of [new URL(process.env[f.ownerEnv]).username,f.role,f.leaseRole])
          await f.admin.query(`ALTER ROLE "${role}" NOLOGIN`);
      }}));
    function read(kind,limit,actor){
      authorize();
      if(actor!==principal || actor._app_id!==f.scope._app_id || actor._env!==f.scope._env || actor.entity!=='keys')throw Error('denied');
      const page={_limit:limit,_sort:{_sort_by:'amount',_sort_order:'desc'}};
      if(h)return h.read('keys',kind,kind==='get'?{_id:key}:{},page);
      return kind==='get'?provider.get(key):kind==='count'?provider.count():provider.find({},page);
    }
    let total=0;
    for(const n of [0,1,100,512]){
      if(n)await measure('writes/'+n,async()=>{
        while(total<n){
          const id=total===0?key:randomUUID();
          assert.equal((await f.command('add',{_entity:'keys',_data:{_id:id,key:id,amount:total%7}}))._ok,true);
          total++;
        }
      });
      const limit=n===512?512:100;
      const reference=await provider.find({},{_limit:limit,_sort:{_sort_by:'amount',_sort_order:'desc'}});
      for(let iteration=0;iteration<5;iteration++)for(const op of ['get','count','page']){
        const result=await measure(process.env.PROFILE+'/'+n+'/'+op,()=>read(op,limit,principal));
        const m=evidence.at(-1);
        assert.deepEqual([m.auth,m.checkouts,m.connects,m.completed],[1,1,0,m.sql]);
        if(managed)assert.equal(m.sql,1);
        if(process.env.XPELL_TEST_COUNTS==='1')assert.deepEqual([m.serverTop,m.serverNested],[m.sql,0]);
        if(op==='get')assert.equal(result?._id,n?key:undefined);
        if(op==='count')assert.equal(result,n);
        if(op==='page')assert.deepEqual(result,reference);
      }
    }
    if(h)assert.throws(()=>h.read('keys','page',{},{_limit:513}));
  } finally {
    if(process.env.METRICS)fs.writeFileSync(process.env.METRICS,JSON.stringify(evidence));
    await h?.close();
    await f.owner.close();
  }
});
