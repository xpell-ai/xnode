import test from 'node:test';
import assert from 'node:assert/strict';
import { EntityProviderRegistry, resolveEntityProviderType as resolve } from '../dist/XEntityManager/EntityProviderRegistry.js';
import { XEntityManager } from '../dist/XEntityManager/XEntityManager.js';
import { Scratch, descriptor } from './extension-adapter.mjs';
import { _x } from '../dist/index.js';

const key = 'ext-scratch', factory = o => new Scratch(o);
const def = () => ({ _id:'items', _storage:{ _provider:' EXT-SCRATCH ' }, _schema:{ name:{_type:'String'} } });
const scope = { _app_id:'poc', _env:'test' };
function setup(make = factory) {
  const r = new EntityProviderRegistry(), d = descriptor();
  r.registerProvider(key, make, d);
  d._capabilities.pop();
  return [r,new XEntityManager({_entity_provider_registry:r})];
}
test('source defaults, canonical names, aliases, reserved features and descriptors',()=>{
  assert.equal(resolve(), 'xdb');
  for(const n of ['xdb','memory','sqlite','mongo','postgresql']) assert.equal(resolve(' '+n.toUpperCase()),n);
  const [r]=setup();
  for(const name of ['memory','__proto__',key,' EXT-SCRATCH ', 'ext-../a', 'ext-', '']) assert.throws(()=>r.registerProvider(name,factory,descriptor()));
  for(const d of [null,{}, {_version:2,_capabilities:[]}, ...['app-local-atomic-unit','transactions','unknown'].map(c=>({_version:1,_capabilities:[c]}))])
    assert.throws(()=>r.registerProvider('ext-new',factory,d));
  assert.throws(()=>r.registerProvider('ext-new',null,descriptor()));
  assert.throws(()=>resolve(key));
  assert.equal(resolve(' EXT-SCRATCH ',r),key);
});
test('only host binds, scoped commands dispatch normally and teardown is protected',async()=>{
  const [r,m]=setup();
  await _x.loadModuleAsync(m);
  const call=(op,p)=>_x.execute({_module:'entity-manager',_op:op,_params:{...scope,_entity:'items',...p}});
  assert.equal((await call('register',{_entity:def(),_trusted:true}))._ok,false);
  assert.equal((await r.bind(m,'poc','test',def()))._ok,true);
  assert.throws(()=>r.registerProvider('ext-late',factory,descriptor()));
  const a=await call('add',{_data:{name:'one'}});
  assert.equal(a._ok,true);
  const found=await call('find',{});
  assert.match(JSON.stringify(found),/"one"/);
  for(const p of [{_env:'other'},{_app_id:'other'}]) assert.equal((await call('find',p))._ok,false);
  assert.equal((await call('register',{_entity:{_id:'items',_storage:{_provider:'memory'}}}))._ok,false);
  assert.equal((await call('unregister',{}))._ok,false);
  assert.equal((await r.unbind(m,'poc','test','items'))._ok,true);
  assert.equal((await call('find',{}))._ok,false);
});
test('init races, frozen inputs and scope restrictions',async()=>{
  const {promise,resolve}=Promise.withResolvers();
  const [r,m]=setup(o=>{
    assert.ok(Object.isFrozen(o._definition._storage));
    assert.equal(o._runtime_context._postgresql,undefined);
    const a=factory(o); a.init=()=>promise; return a;
  });
  const d=def(), pending=r.bind(m,'poc','test',d); d._storage._provider='sqlite';
  assert.throws(()=>r.registerProvider('ext-next',factory,descriptor()));
  assert.equal((await r.bind(m,'poc','test',def()))._ok,false);
  assert.equal((await r.unbind(m,'poc','test','items'))._ok,false);
  resolve();assert.equal((await pending)._ok,true);
  const g=def();g._storage._scope='global';assert.equal((await r.bind(m,'poc','test',g))._ok,false);
});
for(const fault of ['scope','descriptor','init','method']) test('reject and dispose on '+fault,async()=>{
  let disposed=0;
  const [r,m]=setup(o=>{
    const a=factory(o);
    if(fault==='scope') a.getPhysicalIdentity=()=>({...o._physical_identity,_app_id:'wrong'});
    if(fault==='descriptor') a.getCapabilities=()=>[];
    if(fault==='init') a.init=async()=>{throw Error('synthetic')};
    if(fault==='method') a.count=null;
    a.dispose=async()=>{disposed++};return a;
  });
  assert.equal((await r.bind(m,'poc','test',def()))._ok,false);
  assert.equal(disposed,1);
  assert.equal((await m._find({_params:{...scope,_entity:'items'}}))._ok,false);
});
