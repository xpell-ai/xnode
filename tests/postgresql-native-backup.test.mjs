import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {Writable} from 'node:stream';
import {fork} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {ownerFixture} from './postgresql-owner-fixture.mjs';
import {fixture} from './postgresql-fixture.mjs';
import {dumpPostgreSQLStore,restorePostgreSQLStore,inspectPostgreSQLStore,provisionPostgreSQLBackupRole,
  provisionPostgreSQLRestoredRoles,retirePostgreSQLSource,inspectPostgreSQLSource,assertPostgreSQLSourceRetired,
  provisionPostgreSQLOwnerRole} from '../dist/index.js';

async function tool(name){
  const directory=process.env.XPELL_PG_TEST_ARCHIVE_BIN ?? process.env.XPELL_PG_TEST_BIN;assert.ok(directory?.startsWith('/'),'explicit qualified native binary directory required');
  const file=path.join(directory,name);return {_path:file,_sha256:createHash('sha256').update(await fs.readFile(file)).digest('hex')};
}
async function scratch(t,bytes){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'issue75-restore-test-'));await fs.chmod(root,0o700);
  const file=path.join(root,'private');const handle=await fs.open(file,'wx+',0o600);await fs.unlink(file);
  await handle.writeFile(bytes);await handle.sync();t.after(async()=>{await handle.close();await fs.rmdir(root);});return handle;
}
const sha=b=>createHash('sha256').update(b).digest('hex');
test('owner loss during native snapshot connection establishment cancels the job and closes ownership within its bound',async t=>{
  const f=await ownerFixture(t,{acquire:false});
  const child=fork(fileURLToPath(new URL('./postgresql-native-backup-cancel-worker.mjs',import.meta.url)),[],{env:{...process.env,XPELL_PG75_ACTOR:JSON.stringify({config:f.config,options:f.options,definitions:f.definitions,entities:f.entities})},stdio:['ignore','pipe','pipe','ipc']});
  t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});
  let result,logs='';child.on('message',r=>result=r);child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);
  const timer=setTimeout(()=>child.kill('SIGKILL'),10000),code=await new Promise(resolve=>child.once('exit',resolve));clearTimeout(timer);
  assert.equal(code,0,JSON.stringify(result??{})+' '+logs);assert.deepEqual(result,{ok:true});
});
test('real pg_dump/pg_restore preserve full records and schema; one-shot role provisioning cannot revive a retired source',async t=>{
  const f=await ownerFixture(t,{backup:true}),id=randomUUID(),bound=await f.bind();
  assert.equal((await bound.commit({_unit_id:randomUUID(),_records:[{_entity:'effects',_id:id,_expect:null,_create:{_id:id,key:id,amount:17}}]}))._ok,true);
  await provisionPostgreSQLBackupRole({...f.maintenance,_backup_role:f.backupRole,_authorize_backup_role:true});
  const pause=await f.owner.quiesce(),connection=f.maintenance._connection;
  const source=await inspectPostgreSQLSource({_owner:f.owner,_pause:pause,_connection:connection});
  const before=await inspectPostgreSQLStore({_owner:f.owner,_pause:pause,_connection:f.config._connections.primary,_entities:f.entities});
  const chunks=[];
  const dumped=await dumpPostgreSQLStore({_owner:f.owner,_pause:pause,_connection:{...connection,_connection_string_env:f.backupEnv},
    _tool:await tool('pg_dump'),_output:new Writable({write(b,_e,done){chunks.push(Buffer.from(b));done();}})});
  const bytes=Buffer.concat(chunks);assert.ok(bytes.length>0);assert.equal(dumped._sha256,sha(bytes));
  const target=await fixture(t,f.definitions,{uninitialized:true,nativeOwnerRole:true,nativeBackupRole:true,
    connection:{_expected_schema_version:3,_expected_store_id:connection._expected_store_id}});
  const targetConnection={...target.maintenance._connection,_expected_schema_version:3};
  const archive=await scratch(t,bytes);
  const restored=await restorePostgreSQLStore({_connection:targetConnection,_tool:await tool('pg_restore'),_archive:archive,_archive_sha256:sha(bytes),_authorize_empty_target:true});
  assert.equal(restored._state,'restored-pending-qualification');
  const roles={...target.maintenance,_connection:targetConnection,_restore:restored,_owner_role:target.leaseRole,_backup_role:target.backupRole,_authorize_restored_roles:true};
  await assert.rejects(()=>provisionPostgreSQLRestoredRoles({...roles,_restore:structuredClone(restored)}));
  await provisionPostgreSQLRestoredRoles(roles);
  await assert.rejects(()=>provisionPostgreSQLRestoredRoles(roles));
  for(const d of f.definitions){const p=target.make(d);await p.init();}
  const c=await target.client();const table=f.inventory._layouts.find(l=>l._definition._id==='effects')._table;
  const saved=(await c.query(`SELECT amount FROM xpell73."${table}" WHERE "_id"=$1`,[id])).rows;
  assert.equal(saved[0].amount,17);assert.equal(before._entities.find(e=>e._logical_entity==='effects')._records[0]._id,id);
  const proof=await retirePostgreSQLSource({_connection:connection,_runtime_role:f.role,_owner_role:f.leaseRole,
    _source:source,_owner:f.owner,_pause:pause,_authorize_source_retirement:true});
  await assertPostgreSQLSourceRetired(proof,source);
  await assert.rejects(()=>provisionPostgreSQLOwnerRole({...f.maintenance,_owner_role:f.leaseRole,_authorize_owner_role:true}));
  await assert.rejects(()=>provisionPostgreSQLRestoredRoles({...roles,_connection:connection}));
  await assertPostgreSQLSourceRetired(proof,source);
  await assert.rejects(async()=>restorePostgreSQLStore({_connection:targetConnection,_tool:await tool('pg_restore'),_archive:archive,_archive_sha256:sha(bytes),_authorize_empty_target:true}));
});

test('native restore rejects unauthenticated digest, named plaintext and forged tool before effects',async t=>{
  const f=await ownerFixture(t,{backup:true}),bytes=Buffer.from('not a native archive'),archive=await scratch(t,bytes),toolInfo=await tool('pg_restore');
  const common={_connection:f.maintenance._connection,_tool:toolInfo,_archive:archive,_archive_sha256:sha(bytes),_authorize_empty_target:true};
  await assert.rejects(()=>restorePostgreSQLStore({...common,_archive_sha256:'0'.repeat(64)}));
  await assert.rejects(()=>restorePostgreSQLStore({...common,_tool:{...toolInfo,_sha256:'0'.repeat(64)}}));
  const named=path.join(os.tmpdir(),'issue75-named-'+randomUUID());const file=await fs.open(named,'wx+',0o600);
  try{await file.writeFile(bytes);await assert.rejects(()=>restorePostgreSQLStore({...common,_archive:file}));}
  finally{await file.close();await fs.unlink(named);}
  await f.owner.probe();
});
