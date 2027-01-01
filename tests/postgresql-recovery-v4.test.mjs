import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Writable} from 'node:stream';
import {createHash,randomUUID} from 'node:crypto';
import {execFileSync,fork} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {Client} from 'pg';
import {ownerFixture} from './postgresql-owner-fixture.mjs';
import {fixture} from './postgresql-fixture.mjs';
import {getPostgreSQLRuntime} from '../dist/XEntityManager/PostgreSQLRuntime.js';
import {MIGRATION_CHECKSUMS} from '../dist/XEntityManager/PostgreSQLSchema.js';
import {canonicalJSON} from '../dist/XEntityManager/PostgreSQLValues.js';
import {migratePostgreSQLStore,provisionPostgreSQLBackupRole,provisionPostgreSQLVerificationRole,inspectPostgreSQLSource,
 dumpPostgreSQLStore,restorePostgreSQLStore,provisionPostgreSQLRestoredRoles,retirePostgreSQLSource,
 selectPostgreSQLRestoreTarget,verifyPostgreSQLTargetAdmission,verifyPostgreSQLSourceRetirement,admitPostgreSQLRestoredTarget} from '../dist/index.js';
const sha=b=>createHash('sha256').update(b).digest('hex');
const tool=async name=>{const p=path.join(process.env.XPELL_PG_TEST_ARCHIVE_BIN ?? process.env.XPELL_PG_TEST_BIN,name);return {_path:p,_sha256:sha(await fs.readFile(p))};};
async function scratch(t,bytes){const root=await fs.mkdtemp(path.join(os.tmpdir(),'issue75-v4-'));await fs.chmod(root,0o700);const f=await fs.open(path.join(root,'plain'),'wx+',0o600);await fs.unlink(path.join(root,'plain'));await f.writeFile(bytes);await f.sync();t.after(async()=>{await f.close();await fs.rmdir(root);});return f;}
const tracking={_policy_sha256:'a'.repeat(64),_routes:['effects','receipts','keys','reference'].map(_entity=>({
 _entity,_domains:[{_space:'individual',_field:'_id'}],_watch:_entity==='effects'
}))};
async function source(t,tls,version=4){
 const f=await ownerFixture(t,{version,tracking,backup:true,connection:tls?{_tls:tls}:undefined});
 await provisionPostgreSQLBackupRole({...f.maintenance,_backup_role:f.backupRole,_authorize_backup_role:true});
 await provisionPostgreSQLVerificationRole({...f.maintenance,_verification_role:f.verificationRole,_authorize_verification_role:true});
 const bound=await f.bind(),id=randomUUID(), receiptId=randomUUID();
 const records=[{_entity:'effects',_id:id,_expect:null,_create:{_id:id,key:id,amount:17}}];
 if(tls) {
  records.push({_entity:'receipts',_id:receiptId,_expect:null,_create:{_id:receiptId,key:receiptId,amount:17,payload:{effect:id}}});
 }
 assert.equal((await bound.commit({_unit_id:randomUUID(),_records:records}))._ok,true);
 const pause=await f.owner.quiesce(),anchor=await inspectPostgreSQLSource({_connection:f.maintenance._connection,_owner:f.owner,_pause:pause});
 const chunks=[];await dumpPostgreSQLStore({_connection:{...f.maintenance._connection,_connection_string_env:f.backupEnv},_owner:f.owner,_pause:pause,_tool:await tool('pg_dump'),_output:new Writable({write(b,e,done){chunks.push(Buffer.from(b));done();}})});
 const bytes=Buffer.concat(chunks),archive=await scratch(t,bytes),origin={_source:anchor,_backup_id:randomUUID(),_archive_sha256:sha(bytes)};
 const authority={_connection:{...f.maintenance._connection,_connection_string_env:f.verificationEnv},_runtime_role:f.role,_owner_role:f.leaseRole};
 const maintenance={...authority,_connection:f.maintenance._connection};
 return {...f,pause,anchor,archive,origin,authority,sourceMaintenance:maintenance,retire:()=>retirePostgreSQLSource({...maintenance,_source:anchor,_origin:origin,_owner:f.owner,_pause:pause,_authorize_source_retirement:true})};
}
async function target(t,s,origin=s.origin,tls){
 const f=await fixture(t,s.definitions,{uninitialized:true,nativeOwnerRole:true,nativeBackupRole:true,connection:{_expected_schema_version:s.maintenance._connection._expected_schema_version,_expected_store_id:s.anchor._store_id,...(tls?{_tls:tls}:{})}});
 const receipt=await restorePostgreSQLStore({_connection:f.maintenance._connection,_tool:await tool('pg_restore'),_archive:s.archive,_archive_sha256:origin._archive_sha256,_authorize_empty_target:true});
 await provisionPostgreSQLRestoredRoles({...f.maintenance,_restore:receipt,_owner_role:f.leaseRole,_backup_role:f.backupRole,_origin:origin,_authorize_restored_roles:true});
 const config=structuredClone(f.runtimeOptions),runtime=f.runtime(config);
 const options={_app_id:'pg73',_env:'test',_connection:'primary',_owner_connection_string_env:f.leaseEnv,_restore_verification_only:true,_entities:s.definitions.map(d=>({_entity:d._id,_unit_write:false,_ordinary_write:false}))};
 const owner=await getPostgreSQLRuntime(runtime).acquireStoreOwner(options,f.entities.map(e=>e._physical_identity));const pause=await owner.quiesce();
 const selection={...s.sourceMaintenance,_source:s.anchor,_target_connection:f.connection,_target_owner:owner,_target_pause:pause,_verification_authority:s.authority,_authorize_target_selection:true};
 return {...f,config,owner,pause,selection};
}
async function actor(t,f,s,changes={},effect){
 const options={_app_id:'pg73',_env:'test',_connection:'primary',_owner_connection_string_env:f.leaseEnv,_restore_source:s.authority,_entities:s.options._entities,...changes};
 const child=fork(fileURLToPath(new URL('./postgresql-recovery-v4-worker.mjs',import.meta.url)),[],{env:{...process.env,XPELL_PG75_ACTOR:JSON.stringify({config:f.config,options,definitions:s.definitions,effect})},stdio:['ignore','pipe','pipe','ipc']});
 t.after(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');});let r,logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);child.on('message',m=>r=m);const timer=setTimeout(()=>child.kill('SIGKILL'),30000);const code=await new Promise(resolve=>child.once('exit',resolve));clearTimeout(timer);assert.equal(code,0,logs);assert.ok(r);return r;
}
test('v5 retirement rejects a stale same-owner archive after a later committed write',async t=>{
 const s=await source(t,undefined,5);
 s.owner.resume(s.pause);
 const id=randomUUID(),unit=await s.bind();
 assert.ok((await unit.commit({_unit_id:randomUUID(),_records:[{_entity:'effects',_id:id,_expect:null,_create:{_id:id,key:id,amount:24}}]}))._ok);
 const pause=await s.owner.quiesce();
 await assert.rejects(()=>retirePostgreSQLSource({...s.sourceMaintenance,_source:s.anchor,_origin:s.origin,_owner:s.owner,
  _pause:pause,_authorize_source_retirement:true}),e=>e._code==='E_ENTITY_POSTGRESQL_SOURCE_RETIREMENT');
 await s.owner.probe();
});

test('v4 migration preserves immutable v1-v3 checksums and quiesces an existing owner; precommit failure rolls back',async t=>{
 const f=await ownerFixture(t),c=await f.client('owner'),pause=await f.owner.quiesce(),before=(await c.query('SELECT * FROM xpell73.ep_migrations ORDER BY version')).rows;
 const input={...f.maintenance,_from_version:3,_to_version:4,_owner_role:f.leaseRole,_owner:f.owner,_pause:pause,_authorize_recovery_migration:true};
 const original=Client.prototype.query;let hit=false;Client.prototype.query=async function(...a){if(!hit&&this.connectionParameters.database===f.db&&String(a[0]).startsWith('CREATE TABLE "xpell73"."ep_restore_admission"')){hit=true;throw Error('SYNTHETIC_MIGRATION_ABORT');}return original.apply(this,a);};
 try{await assert.rejects(()=>migratePostgreSQLStore(input));}finally{Client.prototype.query=original;}
 assert.equal(hit,true);await f.owner.probe();assert.deepEqual((await c.query('SELECT * FROM xpell73.ep_migrations ORDER BY version')).rows,before);assert.equal((await c.query("SELECT to_regclass('xpell73.ep_store_instance') AS t")).rows[0].t,null);
 await migratePostgreSQLStore(input);assert.throws(()=>f.owner.assertOwned());const rows=(await c.query('SELECT * FROM xpell73.ep_migrations ORDER BY version')).rows;assert.deepEqual(rows.slice(0,3),before);assert.deepEqual(rows.map(r=>r.checksum),MIGRATION_CHECKSUMS.slice(1,5));
});
for(const version of [4,5])test('v'+version+' two physical clones compete for one durable target; read-only quarantine, immutable selection, actual writes and restarts',async t=>{
 const s=await source(t,undefined,version),a=await target(t,s),b=await target(t,s);
 if(version===5)for(const f of [a,b]){
  const c=await f.client();
  const {rows:[row]}=await c.query("SELECT coverage, (SELECT count(*) FROM xpell73.ep_change) AS marks, has_table_privilege(current_user,'xpell73.ep_change','INSERT,UPDATE,DELETE') AS writable FROM xpell73.ep_store");
  assert.deepEqual(row,{coverage:null,marks:'0',writable:false});
 }
 for(const f of [a,b]){const c=await f.client();const table=f.inventory._layouts[0]._table;assert.equal((await c.query('SELECT has_table_privilege(current_user,$1,\'INSERT,UPDATE,DELETE\') AS w',['xpell73."'+table+'"'])).rows[0].w,false);}
 await s.retire();const attempts=await Promise.allSettled([selectPostgreSQLRestoreTarget(a.selection),selectPostgreSQLRestoreTarget(b.selection)]);assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
 const winner=attempts[0].status==='fulfilled'?a:b,loser=winner===a?b:a,proof=attempts.find(r=>r.status==='fulfilled').value;
 await assert.rejects(()=>selectPostgreSQLRestoreTarget(loser.selection),e=>e._code==='E_ENTITY_POSTGRESQL_RESTORE_TARGET_SELECTED');
 await assert.rejects(()=>selectPostgreSQLRestoreTarget({...winner.selection,_connection:s.authority._connection}));
 await selectPostgreSQLRestoreTarget(winner.selection);await assert.rejects(()=>admitPostgreSQLRestoredTarget({...winner.maintenance,_admission:{},_authorize_target_admission:true}));
 await admitPostgreSQLRestoredTarget({...winner.maintenance,_admission:proof,_authorize_target_admission:true});
 const admin=await s.client('owner');await assert.rejects(()=>admin.query('UPDATE xpell73.ep_restore_admission SET selected_target=NULL,selection_provenance=NULL'),e=>e.code==='P0001');await assert.rejects(()=>admin.query('TRUNCATE xpell73.ep_restore_admission'),e=>e.code==='P0001');
 await winner.owner.close();await loser.owner.close();assert.equal((await actor(t,winner,s)).ok,true);assert.equal((await actor(t,loser,s)).ok,false);assert.equal((await actor(t,winner,s)).ok,true);
 const verifier=new Client({connectionString:process.env[s.verificationEnv],ssl:false});await verifier.connect();try{await assert.rejects(()=>verifier.query('UPDATE xpell73.ep_restore_admission SET selected_target=selected_target'),e=>e.code==='42501');}finally{await verifier.end();}
});
for(const version of [4,5])test('v'+version+' lost selection COMMIT acknowledgement requires readback; alternate target and unavailability remain fenced',async t=>{
 const s=await source(t,undefined,version),a=await target(t,s);await s.retire();const original=Client.prototype.query;let lost=false,armed=false;Client.prototype.query=async function(...args){if(this.connectionParameters.database===s.db&&String(args[0]).includes('SET selected_target=$1'))armed=true;const r=await original.apply(this,args);if(armed&&!lost&&this.connectionParameters.database===s.db&&args[0]==='COMMIT'){lost=true;throw Error('SYNTHETIC_SELECTION_REPLY_LOST');}return r;};
 try{await assert.rejects(()=>selectPostgreSQLRestoreTarget(a.selection),e=>e._code==='E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN');}finally{Client.prototype.query=original;}
 assert.equal(lost,true);const proof=await verifyPostgreSQLTargetAdmission({_connection:a.connection,_source_authority:s.authority});await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});await a.owner.close();
 assert.equal((await actor(t,a,s)).ok,true);const saved=process.env[s.verificationEnv];process.env[s.verificationEnv]=saved.replace(':'+process.env.XPELL_PG_TEST_PORT+'/',':58779/');try{assert.equal((await actor(t,a,s)).ok,false);}finally{process.env[s.verificationEnv]=saved;}
 assert.equal((await actor(t,a,s)).ok,true);
});

for(const version of [4,5])test('v'+version+' metadata protection, primary constraints and read-role ACL changes fail closed',async t=>{
 const s=await source(t,undefined,version),c=await s.client('owner'),provider=()=>s.make(s.definitions[0],s.handle);
 for(const setting of ['DISABLE','ENABLE ALWAYS','ENABLE REPLICA']) {
  await c.query('ALTER TABLE xpell73.ep_restore_admission '+setting+' TRIGGER ep_recovery_guard');
  try{await assert.rejects(()=>provider().init());}finally{await c.query('ALTER TABLE xpell73.ep_restore_admission ENABLE TRIGGER ep_recovery_guard');}
 }
 await c.query('ALTER TABLE xpell73.ep_store_instance DROP CONSTRAINT ep_store_instance_pkey');
 try{await assert.rejects(()=>provider().init());}finally{await c.query('ALTER TABLE xpell73.ep_store_instance ADD CONSTRAINT ep_store_instance_pkey PRIMARY KEY(singleton)');}
 await c.query('ALTER TABLE xpell73.ep_store_instance SET UNLOGGED');
 try{await assert.rejects(()=>provider().init());}finally{await c.query('ALTER TABLE xpell73.ep_store_instance SET LOGGED');}
 await c.query('GRANT UPDATE ON xpell73.ep_restore_admission TO "'+s.role+'"');
 try{await assert.rejects(()=>provider().init());}finally{await c.query('REVOKE UPDATE ON xpell73.ep_restore_admission FROM "'+s.role+'"');}
 await provider().init();
});

for(const version of [4,5])test('v'+version+' unexpected quarantine writers, forged pauses and wrong backup provenance cannot select a target',async t=>{
 const s=await source(t,undefined,version),a=await target(t,s),c=await a.client('owner'),table=a.inventory._layouts[0]._table;await s.retire();
 await c.query('GRANT UPDATE ON xpell73."'+table+'" TO PUBLIC');
 try{await assert.rejects(()=>selectPostgreSQLRestoreTarget(a.selection),e=>e._code==='E_ENTITY_POSTGRESQL_ROLE');}finally{await c.query('REVOKE UPDATE ON xpell73."'+table+'" FROM PUBLIC');}
 await assert.rejects(()=>selectPostgreSQLRestoreTarget({...a.selection,_target_pause:{}}));
 await assert.rejects(()=>selectPostgreSQLRestoreTarget({...a.selection,_source:{...s.anchor,_incarnation:randomUUID()}}));
 assert.equal((await (await s.client('owner')).query('SELECT selected_target FROM xpell73.ep_restore_admission')).rows[0].selected_target,null);await a.owner.probe();
});

for(const version of [4,5])test('v'+version+' restart refuses altered target incarnation and regranted source writes; a maintenance URI is not a verifier',async t=>{
 const s=await source(t,undefined,version),a=await target(t,s);await s.retire();const proof=await selectPostgreSQLRestoreTarget(a.selection);await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});await a.owner.close();
 await assert.rejects(()=>verifyPostgreSQLTargetAdmission({_connection:a.connection,_source_authority:s.sourceMaintenance}),e=>e._code==='E_ENTITY_POSTGRESQL_ROLE');
 const c=await a.client('owner'),instance=(await c.query('SELECT incarnation FROM xpell73.ep_store_instance')).rows[0].incarnation,next=randomUUID();
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' DISABLE TRIGGER ep_recovery_guard');
 await c.query('UPDATE xpell73.ep_store_instance SET incarnation=$1',[next]);await c.query('UPDATE xpell73.ep_restore_admission SET source_incarnation=$1',[next]);
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' ENABLE TRIGGER ep_recovery_guard');
 assert.equal((await actor(t,a,s)).ok,false);
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' DISABLE TRIGGER ep_recovery_guard');
 await c.query('UPDATE xpell73.ep_store_instance SET incarnation=$1',[instance]);await c.query('UPDATE xpell73.ep_restore_admission SET source_incarnation=$1',[instance]);
 for(const table of ['ep_store_instance','ep_restore_admission'])await c.query('ALTER TABLE xpell73.'+table+' ENABLE TRIGGER ep_recovery_guard');
 const sc=await s.client('owner'),table=s.inventory._layouts[0]._table;await sc.query('GRANT UPDATE ON xpell73."'+table+'" TO "'+s.role+'"');
 try{assert.equal((await actor(t,a,s)).ok,false);}finally{await sc.query('REVOKE UPDATE ON xpell73."'+table+'" FROM "'+s.role+'"');}
 assert.equal((await actor(t,a,s)).ok,true);
});

test('v4 migration lost COMMIT acknowledgement is uncertain; readback identifies v4 without migration replay',async t=>{
 const f=await ownerFixture(t),pause=await f.owner.quiesce(),input={...f.maintenance,_from_version:3,_to_version:4,_owner_role:f.leaseRole,_owner:f.owner,_pause:pause,_authorize_recovery_migration:true};
 const original=Client.prototype.query;let armed=false,lost=false;Client.prototype.query=async function(...a){if(this.connectionParameters.database===f.db&&String(a[0]).includes('SET schema_version=4'))armed=true;const r=await original.apply(this,a);if(armed&&!lost&&this.connectionParameters.database===f.db&&a[0]==='COMMIT'){lost=true;throw Error('SYNTHETIC_MIGRATION_REPLY_LOST');}return r;};
 try{await assert.rejects(()=>migratePostgreSQLStore(input),e=>e._code==='E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN');}finally{Client.prototype.query=original;}
 assert.equal(lost,true);assert.throws(()=>f.owner.assertOwned());const c=await f.client('owner');assert.equal((await c.query('SELECT schema_version FROM xpell73.ep_store')).rows[0].schema_version,4);assert.equal((await c.query('SELECT count(*)::int AS n FROM xpell73.ep_migrations')).rows[0].n,4);
 await f.owner.close();const config=structuredClone(f.config);config._connections.primary._expected_schema_version=4;assert.equal((await actor(t,{...f,config},{...f,authority:undefined})).ok,true);
});

for(const version of [4,5])test('v'+version+' real process death around selection and target COMMIT keeps zero-or-one writer and permits controlled same-target reconciliation',async t=>{
 for(const [point,exitCode] of [['before_selection_commit',81],['after_selection_commit',82],['before_target_commit',84],['after_target_commit',83]])await t.test(point,async t=>{
  const s=await source(t,undefined,version),a=await target(t,s);await s.retire();await a.owner.close();
  const readerOptions={_app_id:'pg73',_env:'test',_connection:'primary',_owner_connection_string_env:a.leaseEnv,_restore_verification_only:true,_entities:s.definitions.map(d=>({_entity:d._id,_unit_write:false,_ordinary_write:false}))};
  const {_target_owner,_target_pause,...selection}=a.selection;
  const child=fork(fileURLToPath(new URL('./postgresql-recovery-v4-crash-worker.mjs',import.meta.url)),[],{env:{...process.env,XPELL_PG75_ACTOR:JSON.stringify({config:a.config,definitions:s.definitions,readerOptions,selection,maintenance:a.maintenance,point})},stdio:['ignore','pipe','pipe','ipc']});
  let logs='';child.stdout.on('data',b=>logs+=b);child.stderr.on('data',b=>logs+=b);const timer=setTimeout(()=>child.kill('SIGKILL'),30000);const code=await new Promise(r=>child.once('exit',r));clearTimeout(timer);assert.equal(code,exitCode,logs);
  const slot=(await (await s.client('owner')).query('SELECT selected_target FROM xpell73.ep_restore_admission')).rows[0];
  if(point==='before_selection_commit'){assert.equal(slot.selected_target,null);await assert.rejects(()=>verifyPostgreSQLTargetAdmission({_connection:a.connection,_source_authority:s.authority}));}
  else assert.notEqual(slot.selected_target,null);
  const ordinary=await actor(t,a,s);assert.equal(ordinary.ok,point==='after_target_commit');
  if(point!=='after_target_commit') {
   const runtime=a.runtime(a.config),reader=await getPostgreSQLRuntime(runtime).acquireStoreOwner(readerOptions,a.entities.map(e=>e._physical_identity)),pause=await reader.quiesce();
   const proof=await selectPostgreSQLRestoreTarget({...selection,_target_owner:reader,_target_pause:pause});await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});await reader.close();
  }
  assert.equal((await actor(t,a,s)).ok,true);
 });
});

test('v4 uncertain migration stays uncertain when the old ownership session is also lost after COMMIT',async t=>{
 const f=await ownerFixture(t),pause=await f.owner.quiesce(),input={...f.maintenance,_from_version:3,_to_version:4,_owner_role:f.leaseRole,_owner:f.owner,_pause:pause,_authorize_recovery_migration:true};
 const original=Client.prototype.query;let armed=false,lost=false;Client.prototype.query=async function(...a){if(this.connectionParameters.database===f.db&&String(a[0]).includes('SET schema_version=4'))armed=true;const r=await original.apply(this,a);if(armed&&!lost&&this.connectionParameters.database===f.db&&a[0]==='COMMIT'){lost=true;await f.owner.close();throw Error('SYNTHETIC_COMMIT_AND_OWNER_REPLY_LOST');}return r;};
 try{await assert.rejects(()=>migratePostgreSQLStore(input),e=>e._code==='E_ENTITY_POSTGRESQL_WRITE_UNCERTAIN');}finally{Client.prototype.query=original;}
 assert.equal(lost,true);assert.equal((await (await f.client('owner')).query('SELECT schema_version FROM xpell73.ep_store')).rows[0].schema_version,4);
});

for(const version of [4,5])test('v'+version+' target admission cannot grant business writes to a different runtime role',async t=>{
 const s=await source(t,undefined,version),a=await target(t,s);await s.retire();const proof=await selectPostgreSQLRestoreTarget(a.selection);
 await assert.rejects(()=>admitPostgreSQLRestoredTarget({...a.maintenance,_runtime_role:a.backupRole,_admission:proof,_authorize_target_admission:true}),e=>e._code==='E_ENTITY_POSTGRESQL_ROLE');
 const c=await a.client('owner');assert.equal((await c.query('SELECT lifecycle FROM xpell73.ep_store_instance')).rows[0].lifecycle,'quarantined');
 await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});
});

for(const version of [4,5])test('v'+version+' retirement pins the approved backup before selection and independently rechecks it on restart',async t=>{
 const s=await source(t,undefined,version),old=await target(t,s,{...s.origin,_backup_id:randomUUID()}),current=await target(t,s);
 const retirement={...s.sourceMaintenance,_source:s.anchor,_owner:s.owner,_pause:s.pause,_authorize_source_retirement:true};
 await assert.rejects(()=>retirePostgreSQLSource(retirement));
 await assert.rejects(()=>retirePostgreSQLSource({...retirement,_origin:{...s.origin,_source:{...s.anchor,_epoch:'2'}}}));
 await s.owner.probe();const c=await s.client('owner');assert.equal((await c.query('SELECT lifecycle FROM xpell73.ep_store_instance')).rows[0].lifecycle,'active');
 await s.retire();
 await assert.rejects(()=>selectPostgreSQLRestoreTarget(old.selection));
 assert.equal((await c.query('SELECT selected_target FROM xpell73.ep_restore_admission')).rows[0].selected_target,null,'Rejected backup must not consume the immutable selection slot');
 const proof=await selectPostgreSQLRestoreTarget(current.selection);await admitPostgreSQLRestoredTarget({...current.maintenance,_admission:proof,_authorize_target_admission:true});
 await old.owner.close();await current.owner.close();assert.equal((await actor(t,current,s)).ok,true);
 const approved=(await c.query('SELECT source_anchor FROM xpell73.ep_restore_admission')).rows[0].source_anchor;
 assert.deepEqual(JSON.parse(approved),s.origin);
 for(const altered of [{...s.origin,_backup_id:randomUUID()},{...s.origin,_archive_sha256:'0'.repeat(64)},s.anchor]) {
  // Maintenance-only fault injection leaves the selected target/provenance
  // intact: restart must also check the independent retirement binding.
  await c.query('ALTER TABLE xpell73.ep_restore_admission DISABLE TRIGGER ep_recovery_guard');
  await c.query('UPDATE xpell73.ep_restore_admission SET source_anchor=$1',[canonicalJSON(altered)]);
  await c.query('ALTER TABLE xpell73.ep_restore_admission ENABLE TRIGGER ep_recovery_guard');
  try{
   if('_source' in altered)await verifyPostgreSQLSourceRetirement({...s.authority,_source:s.anchor});
   await assert.rejects(()=>verifyPostgreSQLTargetAdmission({_connection:current.connection,_source_authority:s.authority}));
   assert.equal((await actor(t,current,s)).ok,false);
  }finally{
   await c.query('ALTER TABLE xpell73.ep_restore_admission DISABLE TRIGGER ep_recovery_guard');
   await c.query('UPDATE xpell73.ep_restore_admission SET source_anchor=$1',[approved]);
   await c.query('ALTER TABLE xpell73.ep_restore_admission ENABLE TRIGGER ep_recovery_guard');
  }
 }
 assert.equal((await actor(t,current,s)).ok,true);
});

test('v4 pinned TLS renewal preserves legacy retirement and target selection across restarts',
 {skip:process.env.XPELL_PG_TEST_TLS_RENEWAL !== '1' && 'Requires the isolated TLS renewal fixture'}, async t => {
 const bootstrap=await fixture(t), admin=bootstrap.admin;
 const cluster=process.env.XPELL_PG_TEST_CLUSTER;
 assert.ok(cluster.includes('issue-76-'), 'Renewal requires a verified v4 qualification fixture');
 const certDir=path.join(path.dirname(cluster),'certs');
 const serverCert=path.join(certDir,'server.pem'), serverKey=path.join(certDir,'server.key');
 assert.equal((await admin.query('SHOW ssl_cert_file')).rows[0].ssl_cert_file,serverCert);
 assert.equal((await admin.query('SHOW ssl_key_file')).rows[0].ssl_key_file,serverKey);
 const initialCert=await fs.readFile(serverCert), initialKey=await fs.readFile(serverKey);
 const temporary=await fs.mkdtemp(path.join(certDir,'renewal-'));
 const original=path.join(temporary,'original.pem'), first=path.join(temporary,'first.pem');
 const second=path.join(temporary,'second.pem'), wrongName=path.join(temporary,'wrong-name.pem');
 const differentKey=path.join(temporary,'different-key.pem'), unrelatedKey=path.join(temporary,'different.key');
 const extension=path.join(temporary,'ext.cnf'), csr=path.join(temporary,'request.csr');
 const mode=_ca_file=>({_mode:'verify',_ca_file});
 const live=async (connection,ca)=>{
  const client=new Client({connectionString:process.env[connection._connection_string_env],
   ssl:{ca:await fs.readFile(ca,'utf8'),rejectUnauthorized:true},connectionTimeoutMillis:2000});
  try { await client.connect(); return (await client.query('SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()')).rows[0].ssl; }
  finally { await client.end(); }
 };
 async function install(cert,key=initialKey) {
  for(const [file,bytes] of [[serverKey,key],[serverCert,cert]]) {
   await fs.writeFile(file+'.next',bytes,{mode:0o600});
   await fs.rename(file+'.next',file);
  }
  const read=async()=>String((await admin.query('SELECT pg_conf_load_time()::text AS loaded')).rows[0].loaded);
  const before=await read();
  assert.equal((await admin.query('SELECT pg_reload_conf() AS ok')).rows[0].ok,true);
  for(let i=0;i<100;i++) {
   await delay(25);
   if(await read()!==before)return;
  }
  assert.fail('Disposable server failed to reload TLS');
 }
 t.after(()=>fs.rm(temporary,{force:true,recursive:true}));
 const generate=async (output,key,host,expiry)=>{
  await fs.writeFile(extension,'subjectAltName='+host+'\nbasicConstraints=critical,CA:TRUE\n');
  execFileSync('openssl',['req','-new','-key',key,'-subj','/CN=synthetic-renewal','-out',csr],{stdio:'pipe'});
  execFileSync('openssl',['x509','-req','-in',csr,'-signkey',key,'-days','5','-extfile',extension,
   ...(expiry?['-not_after',expiry]:[]),'-out',output],{stdio:'pipe'});
 };
 const expires=new Date(Date.now()+30_000);
 const expiresASN1=expires.toISOString().replace(/[-:T]/g,'').slice(0,14)+'Z';
 const ip='IP:127.0.0.1';
 await generate(original,serverKey,ip,expiresASN1);
 await generate(first,serverKey,ip);
 await generate(second,serverKey,ip);
 await generate(wrongName,serverKey,'DNS:wrong.synthetic.invalid');
 execFileSync('openssl',['genpkey','-algorithm','RSA','-pkeyopt','rsa_keygen_bits:2048','-out',unrelatedKey],{stdio:'pipe'});
 await generate(differentKey,unrelatedKey,ip);
 try {
  await install(await fs.readFile(original));
  assert.equal(await live(bootstrap.connection,original),true);
  const s=await source(t,mode(original)), a=await target(t,s,s.origin,mode(original));
  const stale=await target(t,s,{...s.origin,_backup_id:randomUUID()},mode(original));
  await s.retire();
  const proof=await selectPostgreSQLRestoreTarget(a.selection);
  await admitPostgreSQLRestoredTarget({...a.maintenance,_admission:proof,_authorize_target_admission:true});
  await a.owner.close(); await stale.owner.close();
  const sourceAdmin=await s.client('owner'), targetAdmin=await a.client('owner');
  const rows=async (client,table)=> (await client.query('SELECT to_jsonb(x) AS row FROM xpell73."'+table+'" x ORDER BY 1')).rows;
  const tables=s.inventory._layouts.map(layout=>layout._table);
  const evidence=['ep_migrations','ep_restore_admission','ep_store_instance'];
  const snapshot=async (client,names)=>Promise.all(names.map(name=>rows(client,name)));
  const sourceEvidence=await snapshot(sourceAdmin,[...tables,...evidence,'ep_fence']);
  const targetEvidence=await snapshot(targetAdmin,evidence);
  assert.deepEqual(await snapshot(targetAdmin,tables),sourceEvidence.slice(0,tables.length));
  // Simulate an outstanding operation created by the admitted target, after
  // backup and retirement. Restart must preserve its exact data.
  const pending={amount:Number.MAX_SAFE_INTEGER,payload:{state:'unresolved',held:11}};
  assert.equal((await actor(t,a,s,{},pending)).ok,true);
  const targetData=await snapshot(targetAdmin,tables);
  const withTLS=(f,tls)=>({...f,config:{...f.config,_connections:{primary:{...f.config._connections.primary,_tls:tls}}},
   connection:{...f.connection,_tls:tls}});
  const authority=tls=>({...s.authority,_connection:{...s.authority._connection,_tls:tls}});
  const verify=(tls,sourceTLS=tls,f=a)=>verifyPostgreSQLTargetAdmission({_connection:{...f.connection,_tls:tls},_source_authority:authority(sourceTLS)});
  const retirement=tls=>verifyPostgreSQLSourceRetirement({...authority(tls),_source:s.anchor});
  const code=name=>error=>error?._code==='E_ENTITY_POSTGRESQL_'+name;

  await delay(Math.max(0,expires-Date.now()+1000));
  await assert.rejects(()=>live(s.authority._connection,original),{code:'CERT_HAS_EXPIRED'});
  await install(await fs.readFile(first));
  assert.equal(await live(s.authority._connection,first),true);
  assert.equal(await live(a.connection,first),true);
  await assert.rejects(()=>retirement(mode(first)),code('SOURCE_RETIREMENT'));
  assert.deepEqual(await actor(t,withTLS(a,mode(first)),{...s,authority:authority(mode(first))}),
   {ok:false,code:'E_ENTITY_POSTGRESQL_SOURCE_RETIREMENT'});
  t.diagnostic('Live source and target TLS verified after renewal. Legacy retirement rejected the updated trust bytes.');
  if(process.env.XPELL_PG_EXPECT_BASELINE_TLS_FAILURE==='1')return;
  const renewed=(_ca_file,_previous_ca_file=original)=>({...mode(_ca_file),_previous_ca_file});
  await retirement(renewed(first));
  await assert.rejects(()=>verify(mode(first),renewed(first)),code('RESTORE_ADMISSION'));
  await assert.rejects(()=>retirement(renewed(first,second)),code('SOURCE_RETIREMENT'));
  const rewritten=path.join(temporary,'rewritten.pem');
  await fs.writeFile(rewritten,Buffer.concat([await fs.readFile(original),Buffer.from('\n')]));
  await assert.rejects(()=>retirement(renewed(first,rewritten)),code('SOURCE_RETIREMENT'));
  await assert.rejects(()=>verify(renewed(first),renewed(first),stale),code('RESTORE_ADMISSION'));
  await assert.rejects(()=>verifyPostgreSQLTargetAdmission({_connection:withTLS(a,renewed(first)).connection,
   _source_authority:{...authority(renewed(first)),_connection:{...authority(renewed(first))._connection,_connection_string_env:s.ownerEnv}}}),code('ROLE'));
  assert.equal((await actor(t,withTLS(s,renewed(first)),{...s,authority:undefined})).ok,false);

  for(const [cert,key,error] of [[second,initialKey,undefined],[wrongName,initialKey,'ERR_TLS_CERT_ALTNAME_INVALID'],
   [differentKey,await fs.readFile(unrelatedKey),undefined],[original,initialKey,'CERT_HAS_EXPIRED'],[first,initialKey,undefined]]) {
   await install(await fs.readFile(cert),key);
   if(error) {
    await assert.rejects(()=>live(s.authority._connection,cert),{code:error});
    await assert.rejects(()=>verify(renewed(cert)),code('SOURCE_RETIREMENT'));
    continue;
   }
   assert.equal(await live(s.authority._connection,cert),true);
   if(cert===differentKey) {
    await assert.rejects(()=>verify(renewed(cert)),code('SOURCE_RETIREMENT'));
    continue;
   }
   await assert.rejects(()=>verify(renewed(wrongName)),code('SOURCE_RETIREMENT'));
   const candidate=withTLS(a,renewed(cert)), sVerified={...s,authority:authority(renewed(cert))};
   await verify(renewed(cert));
   const owner=await getPostgreSQLRuntime(a.runtime(candidate.config)).acquireStoreOwner(
    {...s.options,_owner_connection_string_env:a.leaseEnv,_restore_source:sVerified.authority},a.entities.map(e=>e._physical_identity));
   try { assert.deepEqual(await actor(t,candidate,sVerified),{ok:false,code:'E_ENTITY_POSTGRESQL_OWNER_BUSY'}); }
   finally { await owner.close(); }
   assert.equal((await actor(t,candidate,sVerified)).ok,true);
  }
  assert.deepEqual(await snapshot(sourceAdmin,[...tables,...evidence,'ep_fence']),sourceEvidence);
  assert.deepEqual(await snapshot(targetAdmin,evidence),targetEvidence);
  const after=await snapshot(targetAdmin,tables);
  for(const [index,table] of tables.entries()) {
   if(table==='effects') {
    assert.equal(after[index].length,targetData[index].length+2);
    for(const row of targetData[index])assert.ok(after[index].some(r=>canonicalJSON(r)===canonicalJSON(row)));
   } else assert.deepEqual(after[index],targetData[index]);
  }
 } finally {
  await install(initialCert);
 }
});
