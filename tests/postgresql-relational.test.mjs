import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture,simpleDefinition,isPGError} from './postgresql-fixture.mjs';
import {physicalTableNames,quote} from '../dist/XEntityManager/PostgreSQLValues.js';
import {MIGRATION_CHECKSUMS} from '../dist/XEntityManager/PostgreSQLSchema.js';

const objectFields={details:{_type:'Object'},items:{_type:'Array'},when:{_type:'Date',_index:true}};
test('physical relational columns support direct SQL with native types and no complete JSON duplicate',async t=>{
 const d=simpleDefinition('aime-user',{...objectFields,_first_name:{_type:'String'},_last_name:{_type:'String'},_email:{_type:'String',_index:{_unique:true}}});
 const f=await fixture(t,[d]),p=f.make();await p.init();
 const row=await p.add({name:'one',_first_name:'Synthetic',_last_name:'User',_email:'owner@example.invalid',score:1.25,active:true,when:'2026-11-30T12:34:56.123Z',details:{z:2,a:[true,null,1.5]},items:['שלום','😀']});
 const c=await f.client();assert.deepEqual((await c.query('SELECT _first_name,_last_name,_email FROM xpell73."aime-user"')).rows,[{_first_name:'Synthetic',_last_name:'User',_email:'owner@example.invalid'}]);
 const columns=(await c.query("SELECT column_name,data_type,collation_name FROM information_schema.columns WHERE table_schema='xpell73' AND table_name='aime-user'")).rows;
 const type=n=>columns.find(c=>c.column_name===n)?.data_type;
 assert.equal(type('_json'),undefined);assert.equal(type('_email'),'text');assert.equal(type('score'),'double precision');assert.equal(type('active'),'boolean');assert.equal(type('when'),'timestamp with time zone');assert.equal(type('details'),'jsonb');assert.equal(type('items'),'jsonb');
 assert.equal(columns.find(c=>c.column_name==='_email').collation_name,'C');
 assert.deepEqual((await c.query('SELECT details->>\'z\' AS z,items->>0 AS item FROM xpell73."aime-user"')).rows,[{z:'2',item:'שלום'}]);
 assert.deepEqual(await p.get(row._id),row);
 await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');await c.query('UPDATE xpell73."aime-user" SET score=2.5 WHERE "_id"=$1',[row._id]);await c.query('COMMIT');assert.equal((await p.get(row._id)).score,2.5);
});

test('missing and explicit null remain distinct; malformed missing metadata fails before effects',async t=>{
 const f=await fixture(t,[simpleDefinition('presence',objectFields)]),p=f.make();await p.init();
 const a=await p.add({name:'absent'}),b=await p.add({name:'null',note:null,details:null,items:null,when:null});
 assert.deepEqual(await p.get(a._id),a);assert.deepEqual(await p.get(b._id),b);assert.equal(Object.hasOwn(await p.get(a._id),'note'),false);assert.equal((await p.get(b._id)).note,null);
 const owner=await f.client('owner');
 for(const missing of [['_id'],['unknown'],['note','note'],['name']]) {
  await owner.query('BEGIN ISOLATION LEVEL SERIALIZABLE');await assert.rejects(owner.query('UPDATE xpell73.presence SET "_xpell_absent"=$1 WHERE "_id"=$2',[missing,b._id]));await owner.query('ROLLBACK');
 }
 assert.deepEqual(await p.get(b._id),b);
});

test('quoted, long, mixed-case and technical-name collisions preserve logical fields',async t=>{
 const extra={'select':{_type:'String'},'say"hello':{_type:'String'},'_row_key':{_type:'String'},'_xpell_absent':{_type:'String'},['long_'+ 'ש'.repeat(70)]:{_type:'String'}};
 const d=simpleDefinition('quoted-name',extra),f=await fixture(t,[d]),p=f.make();await p.init();
 const row=await p.add({name:'one',...Object.fromEntries(Object.keys(extra).map(k=>[k,'value']))});assert.deepEqual(await p.get(row._id),row);
 const l=f.inventory._layouts[0];assert.equal(l._table,'quoted-name');assert.notEqual(l._row_key,'_row_key');assert.notEqual(l._absent,'_xpell_absent');
 for(const field of l._fields){assert.ok(Buffer.byteLength(field._column)<=63);if(Buffer.byteLength(field._name)<=63)assert.equal(field._column,field._name);}
 const c=await f.client();assert.equal((await c.query('SELECT "select","say""hello","_row_key","_xpell_absent" FROM xpell73."quoted-name"')).rows[0]['say"hello'],'value');
});

test('scope naming is deterministic, readable and independent of registration order',async t=>{
 const scopes=[{_app_id:'one',_env:'test'},{_app_id:'two',_env:'test'}],defs=scopes.map(()=>simpleDefinition('same'));
 const f=await fixture(t,defs,{entityScopes:scopes});assert.deepEqual([...physicalTableNames(f.entities.map(e=>e._physical_identity))].sort(),[...physicalTableNames(f.entities.map(e=>e._physical_identity).reverse())].sort());
 assert.deepEqual(f.inventory._layouts.map(l=>l._table),['one__test__same','two__test__same']);
 for(let i=0;i<2;i++){const p=f.make(defs[i],f.handle,f.entities[i]._physical_identity);await p.init();await p.add({_id:'same',name:'same',score:i});assert.equal((await p.get('same')).score,i);}
});

test('native JSONB rejects unsupported Unicode and lossy non-JSON input without partial writes',async t=>{
 const f=await fixture(t,[simpleDefinition('json-policy',objectFields)]),p=f.make();await p.init();
 for(const details of [{value:'\0'},{value:'\ud800'},{value:'\udc00'},{['x\0']:1},{value:Infinity},{value:NaN},{value:undefined}])await assert.rejects(p.add({name:'bad',details}));
 assert.equal(await p.count(),0);
 const row=await p.add({name:'good',details:{large:Number.MAX_VALUE,small:Number.MIN_VALUE,integer:Number.MAX_SAFE_INTEGER,zero:-0,unicode:'שלום😀'},items:[null,false,{b:1,a:2}]});assert.deepEqual(await p.get(row._id),row);
});

test('native date range and millisecond decoding preserve values and portable ISO ordering',async t=>{
 const f=await fixture(t,[simpleDefinition('dates',objectFields)]),p=f.make();await p.init();
 const times=[new Date(-210866803200000).toISOString(),'0000-01-01T00:00:00.000Z','-000001-01-01T00:00:00.000Z','-001000-01-01T00:00:00.000Z','2026-11-30T12:34:56.123Z','+010000-01-01T00:00:00.000Z',new Date(8640000000000000).toISOString()];
 for(let i=0;i<times.length;i++){const row=await p.add({_id:String(i),name:'date-'+i,when:times[i]});assert.equal((await p.get(row._id)).when,times[i]);}
 const sorted=[...times].sort();assert.deepEqual((await p.find({}, {_sort:{_sort_by:'when'}}))._data.map(r=>r.when),sorted);
 assert.deepEqual((await p.find({when:{_gte:'0000-01-01T00:00:00.000Z'}},{_sort:{_sort_by:'when'}}))._data.map(r=>r.when),sorted.filter(v=>v>='0000-01-01T00:00:00.000Z'));
 await assert.rejects(p.add({name:'out-of-range',when:new Date(-8640000000000000).toISOString()}),isPGError('VALUE_RANGE'));
});

test('bounded text uses native unique B-tree; unbounded keys retain full-value guarded lookup',async t=>{
 const f=await fixture(t,[simpleDefinition('bounded',{code:{_type:'String',_max_length:20,_index:{_unique:true}}})]),p=f.make();await p.init();
 await p.add({name:'a',code:'x'});await assert.rejects(p.add({name:'b',code:'x'}),isPGError('CONSTRAINT'));
 const c=await f.client(),indexes=(await c.query("SELECT pg_get_indexdef(indexrelid) AS ddl,indisunique FROM pg_index WHERE indrelid='xpell73.bounded'::regclass")).rows;
 assert.ok(indexes.some(i=>i.indisunique&&i.ddl.includes('(code)')));assert.ok(f.inventory._layouts[0]._fields.find(f=>f._name==='name')._digest);
});

test('accepted v1-v5 metadata migration checksums remain unchanged',()=>{
 assert.deepEqual(MIGRATION_CHECKSUMS,["","5ecaeceef0b23bac3590f12e1a45461f54f642f0411ded1ec21338db74c0c4c8","ec3268246efaaaad97b068a806552335bc24e23a21c0c42bb7a2cb9645e6b715","850a3a958c77eceaf0511d93fb4530faf08fe6c1d4f235c1f1d033db50cc6a7d","6c4565501ace85f532fc9939e4c45d2071667259d514eae8da1c91f47b3c4ffb","5faf90db7799574206553e43a10dfafca7a006ac18c430cf165f1a613a16cbd7"]);
});
